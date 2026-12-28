package api

// Backup tab (Similar, Duplicates, Blurry / eyes): saving a photo's snapshot, moving it to
// Clients/<Client>/Backup/ and putting it back.

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"slices"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// The three backup folders. Each keeps the photo's snapshot for Restore; rows moved before
// snapshots existed (duplicates, review) have none: their file is there, Restore is not.
type backupKind struct{ name, table, sub string }

var (
	backupSimilar    = backupKind{"similar", "similar_backups", "Similar"}
	backupDuplicates = backupKind{"duplicates", "duplicate_backups", "Duplicate"}
	backupReview     = backupKind{"review", "review_backups", "Blur"}
	backupKinds      = []backupKind{backupSimilar, backupDuplicates, backupReview}
)

func pathKind(r *http.Request) (backupKind, error) {
	i := slices.IndexFunc(backupKinds, func(k backupKind) bool { return k.name == r.PathValue("kind") })
	if i < 0 {
		return backupKind{}, fail(404, "Unknown backup folder")
	}
	return backupKinds[i], nil
}

// backupMove is what a backup row needs to know about a photo that is being moved.
type backupMove struct {
	photo      J
	dest       string
	snapshot   string // JSON
	companions string // JSON: [{ original, backup }]
}

// moveToBackup moves one photo (and its RAW files) from its event folder to Backup/<kind>: insert
// saves its backup row, the photo is taken out of the app (faces, ... cascade; kept in the
// snapshot) and the files move inside Clients/. The source file is not touched. All or nothing: on
// failure the files go back. problem says why the photo could not be moved ("" = moved).
func (s *Server) moveToBackup(ctx context.Context, pool *pgxpool.Pool, id int, kind backupKind,
	insert func(tx pgx.Tx, m backupMove) error) (photo J, problem string) {
	// also: two requests can never pick the same free file name
	s.moveMu.Lock()
	defer s.moveMu.Unlock()

	photo, err := one(ctx, pool, `
		SELECT p.id, p.path, p.client_id, p.client_file, p.file_size, p.taken_at, p.similar_group, c.folder
		FROM photos p JOIN clients c ON c.id = p.client_id WHERE p.id = $1`, id)
	if err != nil {
		return J{"id": id}, errText(err)
	}
	if photo == nil {
		return J{"id": id}, "already moved"
	}
	if why := fileProblem(photo); why != "" {
		return photo, why
	}
	folder := strOf(photo, "folder")
	if folder == "" {
		return photo, `the client has no folder yet: click "Update client folder"`
	}
	dir := s.backupDir(folder, kind)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return photo, moveError(err)
	}
	raws, err := query(ctx, pool, "SELECT client_file FROM photo_companions WHERE photo_id = $1 AND client_file IS NOT NULL", id)
	if err != nil {
		return photo, errText(err)
	}

	taken := map[string]bool{}
	file := strOf(photo, "client_file")
	m := backupMove{photo: photo, dest: freeName(dir, filepath.Base(file), taken)}
	todo := []move{{file, m.dest}}
	companions := []J{}
	for _, c := range raws {
		if raw := strOf(c, "client_file"); exists(raw) {
			to := freeName(dir, filepath.Base(raw), taken)
			todo = append(todo, move{raw, to})
			companions = append(companions, J{"original": raw, "backup": to})
		}
	}
	data, err := toJSON(companions)
	if err != nil {
		return photo, err.Error()
	}
	m.companions = string(data)

	var done []move
	err = transaction(ctx, pool, func(tx pgx.Tx) error {
		if m.snapshot, err = photoSnapshot(ctx, tx, id); err != nil {
			return err
		}
		if err := insert(tx, m); err != nil {
			return err
		}
		if _, err := execSQL(ctx, tx, "DELETE FROM photos WHERE id = $1", id); err != nil {
			return err
		}
		for _, f := range todo {
			if err := moveFile(f.from, f.to); err != nil {
				return err
			}
			done = append(done, f)
		}
		return nil
	})
	if err != nil {
		undoMoves(done)
		return photo, moveError(err)
	}
	return photo, ""
}

// photoSnapshot: a photo with everything that points to it, as it is now: the backup tables keep it
// so Restore can put it back with the same id and faces, so the same person numbers and names.
func photoSnapshot(ctx context.Context, tx pgx.Tx, id int) (string, error) {
	guests, err := hasGuestMatches(ctx, tx)
	if err != nil {
		return "", err
	}
	extra := ""
	if guests {
		extra = ", 'guest_matches', (SELECT coalesce(jsonb_agg(to_jsonb(g)), '[]') FROM guest_matches g WHERE g.photo_id = $1)"
	}
	row, err := one(ctx, tx, `SELECT jsonb_build_object(
		'photo', (SELECT to_jsonb(p) FROM photos p WHERE p.id = $1),
		'faces', (SELECT coalesce(jsonb_agg(to_jsonb(f)), '[]') FROM faces f WHERE f.photo_id = $1),
		'companions', (SELECT coalesce(jsonb_agg(to_jsonb(c)), '[]') FROM photo_companions c WHERE c.photo_id = $1),
		'album_photos', (SELECT coalesce(jsonb_agg(to_jsonb(a)), '[]') FROM album_photos a WHERE a.photo_id = $1),
		'album_covers', (SELECT coalesce(jsonb_agg(a.id), '[]') FROM albums a WHERE a.cover_photo_id = $1),
		'best_group_photos', (SELECT coalesce(jsonb_agg(to_jsonb(b)), '[]') FROM best_group_photos b WHERE b.photo_id = $1),
		'duplicates', (SELECT coalesce(jsonb_agg(to_jsonb(d)), '[]') FROM duplicates d WHERE d.photo_id = $1)
		`+extra+`)::text AS s`, id)
	return strOf(row, "s"), err
}

type snapshot struct {
	Photo           map[string]json.RawMessage `json:"photo"`
	Faces           json.RawMessage            `json:"faces"`
	Companions      json.RawMessage            `json:"companions"`
	AlbumPhotos     json.RawMessage            `json:"album_photos"`
	AlbumCovers     []int                      `json:"album_covers"`
	BestGroupPhotos json.RawMessage            `json:"best_group_photos"`
	Duplicates      json.RawMessage            `json:"duplicates"`
	GuestMatches    json.RawMessage            `json:"guest_matches"`
}

// photoValue reads one column of the photo in a snapshot into dest (left alone when it is not there).
func (snap snapshot) photoValue(name string, dest any) error {
	if raw, found := snap.Photo[name]; found {
		return json.Unmarshal(raw, dest)
	}
	return nil
}

// restoreSnapshot puts a photo back: same id, faces (person numbers), album places, ...
func restoreSnapshot(ctx context.Context, tx pgx.Tx, snap snapshot, duplicates bool) (int, error) {
	var id int
	var event *int
	if err := snap.photoValue("id", &id); err != nil {
		return 0, err
	}
	if err := snap.photoValue("event_id", &event); err != nil {
		return 0, err
	}
	if event != nil {
		row, err := one(ctx, tx, "SELECT 1 AS x FROM events WHERE id = $1", *event)
		if err != nil {
			return 0, err
		}
		if row == nil {
			snap.Photo["event_id"] = json.RawMessage("null") // its folder was removed meanwhile
		}
	}
	photo, err := toJSON(snap.Photo)
	if err != nil {
		return 0, err
	}
	rowsOf := func(raw json.RawMessage) string {
		if len(raw) == 0 || string(raw) == "null" {
			return "[]"
		}
		return string(raw)
	}
	covers := snap.AlbumCovers
	if covers == nil {
		covers = []int{}
	}
	type statement struct {
		sql  string
		args []any
	}
	all := []statement{
		{"INSERT INTO photos SELECT * FROM jsonb_populate_record(NULL::photos, $1::jsonb)", []any{string(photo)}},
		{"INSERT INTO faces SELECT * FROM jsonb_populate_recordset(NULL::faces, $1::jsonb) ON CONFLICT DO NOTHING", []any{rowsOf(snap.Faces)}},
		{"INSERT INTO photo_companions SELECT * FROM jsonb_populate_recordset(NULL::photo_companions, $1::jsonb) ON CONFLICT DO NOTHING", []any{rowsOf(snap.Companions)}},
		{`INSERT INTO album_photos SELECT * FROM jsonb_populate_recordset(NULL::album_photos, $1::jsonb) x
			WHERE EXISTS (SELECT 1 FROM albums a WHERE a.id = x.album_id) ON CONFLICT DO NOTHING`, []any{rowsOf(snap.AlbumPhotos)}},
		{"UPDATE albums SET cover_photo_id = $1 WHERE id = ANY($2::int[]) AND cover_photo_id IS NULL", []any{id, covers}},
		{`INSERT INTO best_group_photos SELECT * FROM jsonb_populate_recordset(NULL::best_group_photos, $1::jsonb) x
			WHERE EXISTS (SELECT 1 FROM best_groups g WHERE g.client_id = x.client_id) ON CONFLICT DO NOTHING`, []any{rowsOf(snap.BestGroupPhotos)}},
	}
	if duplicates {
		all = append(all, statement{"INSERT INTO duplicates SELECT * FROM jsonb_populate_recordset(NULL::duplicates, $1::jsonb) ON CONFLICT DO NOTHING", []any{rowsOf(snap.Duplicates)}})
	}
	guests, err := hasGuestMatches(ctx, tx)
	if err != nil {
		return 0, err
	}
	if guests {
		all = append(all, statement{`INSERT INTO guest_matches SELECT * FROM jsonb_populate_recordset(NULL::guest_matches, $1::jsonb) x
			WHERE EXISTS (SELECT 1 FROM guest_visitors g WHERE g.id = x.guest_id) ON CONFLICT DO NOTHING`, []any{rowsOf(snap.GuestMatches)}})
	}
	for _, st := range all {
		if _, err := execSQL(ctx, tx, st.sql, st.args...); err != nil {
			return 0, err
		}
	}
	return id, nil
}

// Backup tab: { similar: [{ group_id, items }], duplicates: [items], review: [items], folders }
// similar is group by group; everything in capture-time order
func (s *Server) getClientBackups(w http.ResponseWriter, r *http.Request) error {
	id, err := pathInt(r, "id")
	if err != nil {
		return err
	}
	ctx := r.Context()
	pool, err := s.db.get(ctx)
	if err != nil {
		return err
	}
	describe := func(rows []J) []J {
		for _, b := range rows {
			b["name"], b["exists"] = baseName(strOf(b, "original_path")), exists(strOf(b, "backup_path"))
		}
		return rows
	}
	rows, err := query(ctx, pool, `
		SELECT id, photo_id, group_id, original_path, backup_path, file_size, taken_at, moved_at,
		       jsonb_array_length(companions) AS companions, true AS restorable
		FROM similar_backups WHERE client_id = $1
		ORDER BY taken_at NULLS LAST, id`, id)
	if err != nil {
		return err
	}
	groups := []J{}
	index := map[int]int{}
	for _, b := range describe(rows) {
		group := intPtr(b, "group_id")
		if group != nil {
			if i, found := index[*group]; found {
				groups[i]["items"] = append(groups[i]["items"].([]J), b)
				continue
			}
			index[*group] = len(groups)
		}
		groups = append(groups, J{"group_id": group, "items": []J{b}})
	}
	others := func(k backupKind, extra string) ([]J, error) {
		rows, err := query(ctx, pool, `
			SELECT id, photo_id, original_path, backup_path, file_size, moved_at, (snapshot->'photo'->>'taken_at')::timestamp AS taken_at,
			       0 AS companions, snapshot IS NOT NULL AS restorable `+extra+`
			FROM `+k.table+` WHERE client_id = $1 ORDER BY taken_at NULLS LAST, id`, id)
		return describe(rows), err
	}
	duplicates, err := others(backupDuplicates, "")
	if err != nil {
		return err
	}
	review, err := others(backupReview, ", reason")
	if err != nil {
		return err
	}
	client, err := one(ctx, pool, "SELECT folder FROM clients WHERE id = $1", id)
	if err != nil {
		return err
	}
	folders := J{}
	for _, k := range backupKinds {
		folders[k.name] = nil
		if folder := strOf(client, "folder"); folder != "" {
			folders[k.name] = s.backupDir(folder, k)
		}
	}
	return ok(w, J{"folder": folders["similar"], "folders": folders, "similar": groups, "duplicates": duplicates, "review": review})
}

func (s *Server) postBackupReveal(w http.ResponseWriter, r *http.Request) error {
	kind, err := pathKind(r)
	if err != nil {
		return err
	}
	body, err := readBody(w, r)
	if err != nil {
		return err
	}
	id, err := optInt(body["client"])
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
	folder := strOf(client, "folder")
	if folder == "" {
		return fail(404, "This client has no folder yet")
	}
	dir := s.backupDir(folder, kind)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	reveal(dir, false)
	return ok(w, J{"ok": true})
}

// the preview the photo had (kept on disk when it was moved)
func (s *Server) getBackupPreview(w http.ResponseWriter, r *http.Request) error {
	kind, err := pathKind(r)
	if err != nil {
		return err
	}
	id, err := pathInt(r, "id")
	if err != nil {
		return err
	}
	pool, err := s.db.get(r.Context())
	if err != nil {
		return err
	}
	row, err := one(r.Context(), pool, "SELECT snapshot->'photo'->>'preview_path' AS file FROM "+kind.table+" WHERE id = $1", id)
	if err != nil {
		return err
	}
	sendPrivate(w, r, strOf(row, "file"))
	return nil
}

// Restore: the file (and RAW companions) go back to their place, and the photo comes back into the
// app with the same id, its faces (so the same person number and name), folder, album places, ...
func (s *Server) postBackupRestore(w http.ResponseWriter, r *http.Request) error {
	kind, err := pathKind(r)
	if err != nil {
		return err
	}
	id, err := pathInt(r, "id")
	if err != nil {
		return err
	}
	ctx := r.Context()
	pool, err := s.db.get(ctx)
	if err != nil {
		return err
	}
	s.moveMu.Lock()
	defer s.moveMu.Unlock()

	b, err := one(ctx, pool, "SELECT * FROM "+kind.table+" WHERE id = $1", id)
	if err != nil {
		return err
	}
	if b == nil {
		return fail(404, "This photo was already restored")
	}
	backup, original, client := strOf(b, "backup_path"), strOf(b, "original_path"), intPtr(b, "client_id")
	raw, has := b["snapshot"].(json.RawMessage)
	if !has {
		return fail(409, "This photo was moved before Restore existed for this folder. The file is at %s; import it again to bring it back.", backup)
	}
	if err := s.jobs.busy(client); err != nil {
		return err
	}
	var snap snapshot
	if err := json.Unmarshal(raw, &snap); err != nil {
		return fmt.Errorf("the saved photo cannot be read: %w", err)
	}
	// back to its event folder in Clients/ (where it was); photos moved before Clients/ existed go
	// back to their source place
	var clientFile *string
	if err := snap.photoValue("client_file", &clientFile); err != nil {
		return err
	}
	back := original
	if clientFile != nil && *clientFile != "" {
		back = *clientFile
	}
	files := []move{{backup, back}}
	var companions []struct{ Original, Backup string }
	if raw, has := b["companions"].(json.RawMessage); has {
		if err := json.Unmarshal(raw, &companions); err != nil {
			return err
		}
	}
	for _, c := range companions {
		files = append(files, move{c.Backup, c.Original})
	}
	if !exists(backup) {
		return fail(404, "The file is no longer in Backup/%s: %s", kind.sub, backup)
	}
	for _, f := range files {
		if exists(f.to) {
			return fail(409, "There is already a file at %s. Move it away first.", f.to)
		}
	}
	again, err := one(ctx, pool, "SELECT 1 AS x FROM photos WHERE path = $1", original)
	if err != nil {
		return err
	}
	if again != nil {
		return fail(409, "This photo was imported again, so it is already in the app.")
	}

	if kind == backupSimilar && snap.Photo != nil {
		snap.Photo["picked_best"] = json.RawMessage("false") // not a chosen best photo any more
	}
	var done []move
	var photoID int
	err = transaction(ctx, pool, func(tx pgx.Tx) error {
		// duplicates: the group was reviewed, so no group row
		if photoID, err = restoreSnapshot(ctx, tx, snap, kind != backupDuplicates); err != nil {
			return err
		}
		if _, err := execSQL(ctx, tx, "DELETE FROM "+kind.table+" WHERE id = $1", id); err != nil {
			return err
		}
		for _, f := range files {
			if !exists(f.from) {
				continue // a RAW companion that went missing
			}
			err := os.MkdirAll(filepath.Dir(f.to), 0o755)
			if err == nil {
				err = moveFile(f.from, f.to)
			}
			if err != nil {
				return fail(500, "Could not move the file back: %s", moveError(err))
			}
			done = append(done, f)
		}
		return nil
	})
	if err != nil {
		undoMoves(done)
		return err
	}
	s.sync.add(client) // its People links again; a renamed event folder gets it
	return ok(w, J{"ok": true, "photo_id": photoID, "path": back})
}
