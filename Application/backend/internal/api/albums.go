package api

// Best Photos group and albums: request handlers.

import (
	"context"
	"net/http"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"
)

const albumSQL = `
	SELECT a.id, a.client_id, a.name, a.cover_photo_id, a.updated_at, a.exported_at, a.export_path,
	       (SELECT count(*) FROM album_photos ap WHERE ap.album_id = a.id)::int AS photo_count,
	       coalesce(a.cover_photo_id, (SELECT ap.photo_id FROM album_photos ap WHERE ap.album_id = a.id
	                                   ORDER BY ap.position LIMIT 1)) AS cover
	FROM albums a`

// clientPhotoIDs: photo ids from the browser: no repeats, all of this client.
func clientPhotoIDs(ctx context.Context, q querier, client int, input any) ([]int, error) {
	ids, err := photoIDs(input)
	if err != nil {
		return nil, err
	}
	rows, err := query(ctx, q, "SELECT id FROM photos WHERE client_id = $1 AND id = ANY($2::int[])", client, ids)
	if err == nil && len(rows) != len(ids) {
		err = fail(400, "Some photos are no longer in this client. Reload the page.")
	}
	return ids, err
}

// nameInsteadOfPath: these answers have the file name, not the whole path.
func nameInsteadOfPath(rows []J) []J {
	for _, p := range rows {
		p["name"] = baseName(strOf(p, "path"))
		delete(p, "path")
	}
	return rows
}

// albumInfo adds folder (of the last export) and status: new, changed (since the export) or exported.
func albumInfo(a J) J {
	dir, exported, updated := strOf(a, "export_path"), strOf(a, "exported_at"), strOf(a, "updated_at")
	delete(a, "export_path")
	delete(a, "exported_at")
	delete(a, "updated_at")
	a["folder"], a["status"] = nil, "new"
	if exists(dir) {
		a["folder"] = dir
		if exported != "" {
			a["status"] = "exported"
			if exported < updated { // ISO times: text order is time order
				a["status"] = "changed"
			}
		}
	}
	return a
}

func (s *Server) readAlbum(ctx context.Context, id int) (J, error) {
	pool, err := s.db.get(ctx)
	if err != nil {
		return nil, err
	}
	album, err := one(ctx, pool, albumSQL+" WHERE a.id = $1", id)
	if err != nil {
		return nil, err
	}
	if album == nil {
		return nil, fail(404, "Album not found")
	}
	photos, err := query(ctx, pool, `SELECT p.id, p.path FROM album_photos ap JOIN photos p ON p.id = ap.photo_id
		WHERE ap.album_id = $1 ORDER BY ap.position, p.id`, id)
	if err != nil {
		return nil, err
	}
	albumInfo(album)["photos"] = nameInsteadOfPath(photos)
	return album, nil
}

// saveAlbum creates (albumID nil) or changes an album. Body: { name, photos: [ids in order], cover }
func (s *Server) saveAlbum(ctx context.Context, client int, albumID *int, body J) (int, error) {
	name := strings.Join(strings.Fields(text(body["name"])), " ")
	if name == "" {
		return 0, fail(400, "Give the album a name")
	}
	if len([]rune(name)) > 80 {
		return 0, fail(400, "The album name is too long (80 letters at most)")
	}
	pool, err := s.db.get(ctx)
	if err != nil {
		return 0, err
	}
	id := 0
	err = transaction(ctx, pool, func(tx pgx.Tx) error {
		if _, err := needClient(ctx, tx, client); err != nil {
			return err
		}
		ids, err := clientPhotoIDs(ctx, tx, client, body["photos"])
		if err != nil {
			return err
		}
		var cover any
		if c, is := body["cover"].(float64); is && slices.Contains(ids, int(c)) {
			cover = int(c)
		}
		var row J
		if albumID == nil {
			row, err = one(ctx, tx, "INSERT INTO albums (client_id, name, cover_photo_id) VALUES ($1, $2, $3) RETURNING id", client, name, cover)
		} else {
			row, err = one(ctx, tx, "UPDATE albums SET name = $2, cover_photo_id = $3, updated_at = now() WHERE id = $1 RETURNING id", *albumID, name, cover)
		}
		if err != nil {
			return err
		}
		if row == nil {
			return fail(404, "Album not found")
		}
		id = intOf(row, "id")
		if _, err := execSQL(ctx, tx, "DELETE FROM album_photos WHERE album_id = $1", id); err != nil {
			return err
		}
		_, err = execSQL(ctx, tx, `INSERT INTO album_photos (album_id, photo_id, position)
			SELECT $1, t.id, t.n FROM unnest($2::int[]) WITH ORDINALITY AS t(id, n)`, id, ids)
		return err
	})
	if hasCode(err, "23505") {
		err = fail(409, `This client already has an album called "%s"`, name)
	}
	return id, err
}

func (s *Server) getBestGroup(w http.ResponseWriter, r *http.Request) error {
	id, err := pathInt(r, "id")
	if err != nil {
		return err
	}
	pool, err := s.db.get(r.Context())
	if err != nil {
		return err
	}
	group, err := one(r.Context(), pool, "SELECT 1 AS x FROM best_groups WHERE client_id = $1", id)
	if err != nil {
		return err
	}
	rows, err := query(r.Context(), pool, `
		SELECT p.id, p.path, p.taken_at, g.state FROM best_group_photos g JOIN photos p ON p.id = g.photo_id
		WHERE g.client_id = $1 ORDER BY p.taken_at NULLS LAST, p.id`, id)
	if err != nil {
		return err
	}
	photos, removed := []J{}, []J{}
	for _, p := range nameInsteadOfPath(rows) {
		if p["state"] == "removed" {
			removed = append(removed, p)
		} else {
			photos = append(photos, p)
		}
	}
	return ok(w, J{"exists": group != nil, "photos": photos, "removed": removed})
}

const touchBestGroup = "INSERT INTO best_groups (client_id) VALUES ($1) ON CONFLICT (client_id) DO UPDATE SET updated_at = now()"

// Collect the group: the best photo of every similar group, plus single photos that are sharp and
// have open eyes (a face whose eyes could not be measured does not count as open).
// Body: { face, photo, eyes } = the limits of the Review sliders. "Keep" there means the photo is
// fine. Photos added or removed by hand stay as they are.
func (s *Server) postBestGroupCollect(w http.ResponseWriter, r *http.Request) error {
	id, err := pathInt(r, "id")
	if err != nil {
		return err
	}
	body, err := readBody(w, r)
	if err != nil {
		return err
	}
	face, ok1 := body["face"].(float64)
	photo, ok2 := body["photo"].(float64)
	eyes, ok3 := body["eyes"].(float64)
	if !ok1 || !ok2 || !ok3 {
		return fail(400, "Bad limits")
	}
	ctx := r.Context()
	pool, err := s.db.get(ctx)
	if err != nil {
		return err
	}
	if _, err := needClient(ctx, pool, id); err != nil {
		return err
	}
	found, err := similarPhotos(ctx, pool, &id)
	if err != nil {
		return err
	}
	sharp := func(p J) bool {
		limit := photo
		if p["blur_source"] == "face" {
			limit = face
		}
		score, measured := p["blur_score"].(float64)
		return boolOf(p, "keep_blurry") || (measured && score >= limit)
	}
	open := func(p J) bool {
		blink, measured := p["blink"].(float64)
		return boolOf(p, "keep_eyes") || (intOf(p, "unreadable") == 0 && (!measured || blink < eyes))
	}
	ids := []int{}
	for _, g := range found.Groups {
		ids = append(ids, column(g.best(), "id")...)
	}
	for _, p := range found.Singles {
		if sharp(p) && open(p) {
			ids = append(ids, intOf(p, "id"))
		}
	}
	err = transaction(ctx, pool, func(tx pgx.Tx) error {
		if _, err := execSQL(ctx, tx, touchBestGroup, id); err != nil {
			return err
		}
		if _, err := execSQL(ctx, tx, "DELETE FROM best_group_photos WHERE client_id = $1 AND state = 'auto'", id); err != nil {
			return err
		}
		_, err := execSQL(ctx, tx, `INSERT INTO best_group_photos (client_id, photo_id) SELECT $1, unnest($2::int[])
			ON CONFLICT (client_id, photo_id) DO NOTHING`, id, ids)
		return err
	})
	if err != nil {
		return err
	}
	return ok(w, J{"ok": true, "collected": len(ids)})
}

// Add or remove by hand. Body: { ids, add: true | false }
func (s *Server) postBestGroupPhotos(w http.ResponseWriter, r *http.Request) error {
	id, err := pathInt(r, "id")
	if err != nil {
		return err
	}
	body, err := readBody(w, r)
	if err != nil {
		return err
	}
	ctx := r.Context()
	pool, err := s.db.get(ctx)
	if err != nil {
		return err
	}
	state := "added"
	if body["add"] == false {
		state = "removed"
	}
	err = transaction(ctx, pool, func(tx pgx.Tx) error {
		if _, err := needClient(ctx, tx, id); err != nil {
			return err
		}
		ids, err := clientPhotoIDs(ctx, tx, id, body["ids"])
		if err != nil {
			return err
		}
		if _, err := execSQL(ctx, tx, touchBestGroup, id); err != nil {
			return err
		}
		_, err = execSQL(ctx, tx, `INSERT INTO best_group_photos (client_id, photo_id, state) SELECT $1, unnest($2::int[]), $3
			ON CONFLICT (client_id, photo_id) DO UPDATE SET state = excluded.state`, id, ids, state)
		return err
	})
	if err != nil {
		return err
	}
	return ok(w, J{"ok": true})
}

func (s *Server) getClientAlbums(w http.ResponseWriter, r *http.Request) error {
	id, err := pathInt(r, "id")
	if err != nil {
		return err
	}
	pool, err := s.db.get(r.Context())
	if err != nil {
		return err
	}
	rows, err := query(r.Context(), pool, albumSQL+" WHERE a.client_id = $1 ORDER BY a.id DESC", id)
	if err != nil {
		return err
	}
	for _, a := range rows {
		albumInfo(a)
	}
	return ok(w, rows)
}

func (s *Server) pathAlbum(r *http.Request) (J, error) {
	id, err := pathInt(r, "id")
	if err != nil {
		return nil, err
	}
	return s.readAlbum(r.Context(), id)
}

func (s *Server) getAlbum(w http.ResponseWriter, r *http.Request) error {
	album, err := s.pathAlbum(r)
	if err != nil {
		return err
	}
	return ok(w, album)
}

func (s *Server) saveAndShow(w http.ResponseWriter, r *http.Request, client int, albumID *int) error {
	body, err := readBody(w, r)
	if err != nil {
		return err
	}
	id, err := s.saveAlbum(r.Context(), client, albumID, body)
	if err != nil {
		return err
	}
	album, err := s.readAlbum(r.Context(), id)
	if err != nil {
		return err
	}
	return ok(w, album)
}

func (s *Server) postClientAlbum(w http.ResponseWriter, r *http.Request) error {
	id, err := pathInt(r, "id")
	if err != nil {
		return err
	}
	return s.saveAndShow(w, r, id, nil)
}

func (s *Server) putAlbum(w http.ResponseWriter, r *http.Request) error {
	album, err := s.pathAlbum(r)
	if err != nil {
		return err
	}
	return s.saveAndShow(w, r, intOf(album, "client_id"), intPtr(album, "id"))
}

// only the album in the app: an exported folder and the photos stay
func (s *Server) deleteAlbum(w http.ResponseWriter, r *http.Request) error {
	id, err := pathInt(r, "id")
	if err != nil {
		return err
	}
	if st := s.jobs.status(); st["running"] == true && st["kind"] == "album" {
		return fail(409, `Wait for "%s" to finish first`, text(st["title"]))
	}
	pool, err := s.db.get(r.Context())
	if err != nil {
		return err
	}
	n, err := execSQL(r.Context(), pool, "DELETE FROM albums WHERE id = $1", id)
	if err != nil {
		return err
	}
	if n == 0 {
		return fail(404, "Album not found")
	}
	return ok(w, J{"ok": true})
}

func (s *Server) postAlbumExport(w http.ResponseWriter, r *http.Request) error {
	album, err := s.pathAlbum(r)
	if err != nil {
		return err
	}
	pool, err := s.db.get(r.Context())
	if err != nil {
		return err
	}
	client, err := needClient(r.Context(), pool, intOf(album, "client_id"))
	if err != nil {
		return err
	}
	err = s.jobs.start(
		jobMeta{kind: "album", title: "Exporting album " + strOf(album, "name"), clientID: intPtr(client, "id"), clientName: client["name"]},
		[]task{{id: "album", label: "Copying photos and making the PDF", args: fixedArgs("export_album.py", "--album", strconv.Itoa(intOf(album, "id")))}})
	if err != nil {
		return err
	}
	return ok(w, s.jobs.status())
}

func (s *Server) postAlbumReveal(w http.ResponseWriter, r *http.Request) error {
	album, err := s.pathAlbum(r)
	if err != nil {
		return err
	}
	folder := strOf(album, "folder")
	rel, err := filepath.Rel(s.cfg.AlbumsDir, folder)
	if folder == "" || err != nil || rel == "." || !filepath.IsLocal(rel) {
		return fail(404, "Not exported yet")
	}
	reveal(folder, false)
	return ok(w, J{"ok": true})
}
