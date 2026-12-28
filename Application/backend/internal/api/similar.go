package api

// Similar photos: burst groups, their best photos, and "Keep all best photos". Also the Review page
// (blurry photos and closed eyes) and the Duplicates tab, which move photos the same way.

import (
	"cmp"
	"context"
	"fmt"
	"math"
	"net/http"
	"slices"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type similarGroup struct {
	ID      int `json:"group_id"`
	Members []J `json:"members"`
}

func (g similarGroup) picked() bool {
	return slices.ContainsFunc(g.Members, func(m J) bool { return boolOf(m, "picked_best") })
}

func (g similarGroup) best() []J {
	out := []J{}
	for _, m := range g.Members {
		if boolOf(m, "best") {
			out = append(out, m)
		}
	}
	return out
}

type similarResult struct {
	People    J              `json:"people"`
	Ungrouped int            `json:"ungrouped"`
	Groups    []similarGroup `json:"groups"`
	Singles   []J            `json:"singles"`
}

// byTime: capture-time order; photos without a time come last.
func byTime(a, b J) int {
	at := func(p J) string { return cmp.Or(strOf(p, "taken_at"), "9") }
	return cmp.Or(strings.Compare(at(a), at(b)), cmp.Compare(intOf(a, "id"), intOf(b, "id")))
}

// similarPhotos: members are in capture-time order and never change place; best photos have
// best: true: the ones the user picked (one or more), else the one with the highest score. Groups
// are in the order of their first photo. singles = photos with nothing similar.
func similarPhotos(ctx context.Context, pool *pgxpool.Pool, client *int) (*similarResult, error) {
	rows, err := query(ctx, pool, `
		SELECT p.id, p.path, p.client_id, p.event_id, p.taken_at, p.similar_group, p.best_score, p.picked_best,
		       p.blur_score, p.blur_source, p.keep_blurry, p.keep_eyes, p.exposure_score,
		       max(greatest(f.blink_left, f.blink_right)) AS blink,
		       (count(*) FILTER (WHERE f.eye_status = 'unreadable'))::int AS unreadable,
		       coalesce(array_agg(DISTINCT f.person_cluster) FILTER (WHERE f.person_cluster IS NOT NULL), '{}') AS people,
		       coalesce(json_agg(json_build_object('c', f.person_cluster, 'b', f.bbox)) FILTER (WHERE f.person_cluster IS NOT NULL), '[]') AS faces
		FROM photos p LEFT JOIN faces f ON f.photo_id = p.id
		WHERE p.preview_path IS NOT NULL AND ($1::int IS NULL OR p.client_id = $1)
		GROUP BY p.id
		ORDER BY p.picked_best DESC, p.best_score DESC NULLS LAST, p.file_size DESC NULLS LAST, p.id`, client)
	if err != nil {
		return nil, err
	}
	// rows come best-first: the first photo seen of each group is its best one when nothing is picked
	out := &similarResult{People: J{}, Groups: []similarGroup{}, Singles: []J{}}
	members := map[int][]J{}
	for _, p := range rows {
		if p["exposure_score"] == nil {
			out.Ungrouped++ // group_similar.py has not looked at it yet
		}
		p["name"], p["best"] = baseName(strOf(p, "path")), false
		group := intPtr(p, "similar_group")
		delete(p, "path")
		delete(p, "similar_group")
		if group == nil {
			out.Singles = append(out.Singles, p)
		} else {
			members[*group] = append(members[*group], p)
		}
	}
	clusters := map[int]bool{}
	for id, ms := range members {
		// a group left with one photo (the others were moved to a backup) has nothing similar any more
		if len(ms) == 1 {
			out.Singles = append(out.Singles, ms[0])
			continue
		}
		g := similarGroup{id, ms}
		if g.picked() {
			for _, m := range ms {
				m["best"] = m["picked_best"]
			}
		} else {
			ms[0]["best"] = true
		}
		slices.SortFunc(ms, byTime)
		for _, m := range ms {
			for _, c := range intsOf(m, "people") {
				clusters[c] = true
			}
		}
		out.Groups = append(out.Groups, g)
	}
	slices.SortFunc(out.Groups, func(a, b similarGroup) int { return byTime(a.Members[0], b.Members[0]) })
	slices.SortFunc(out.Singles, byTime)

	// names of the people in these photos ("Person 12" when not named)
	ids := []int{}
	for c := range clusters {
		ids = append(ids, c)
		out.People[strconv.Itoa(c)] = fmt.Sprintf("Person %d", c)
	}
	named, err := query(ctx, pool, "SELECT cluster, name FROM people WHERE cluster = ANY($1::int[])", ids)
	if err != nil {
		return nil, err
	}
	for _, p := range named {
		if name := strOf(p, "name"); name != "" {
			out.People[strconv.Itoa(intOf(p, "cluster"))] = name
		}
	}
	return out, nil
}

// keepPlan, "Keep all best photos": the best photos of every group stay, every other photo of the
// groups goes to Backup > Similar. Same rule as keepPlan() in frontend/src/pages/Similar.jsx.
func keepPlan(groups []similarGroup) (keep, rest []J) {
	keep, rest = []J{}, []J{}
	for _, g := range groups {
		for _, m := range g.Members {
			if boolOf(m, "best") {
				keep = append(keep, m)
			} else {
				rest = append(rest, m)
			}
		}
	}
	return
}

// groupsLeft: how many groups have no best photo the user chose or accepted.
func groupsLeft(groups []similarGroup) int {
	n := 0
	for _, g := range groups {
		if !g.picked() {
			n++
		}
	}
	return n
}

func (s *Server) getSimilar(w http.ResponseWriter, r *http.Request) error {
	client, err := queryInt(r, "client")
	if err != nil {
		return err
	}
	pool, err := s.db.get(r.Context())
	if err != nil {
		return err
	}
	found, err := similarPhotos(r.Context(), pool, client)
	if err != nil {
		return err
	}
	return ok(w, found)
}

// Best photos of a group. Body:
//
//	{ id }               "Make best": this photo is the only best one of its group
//	{ id, also: true }   "Also best": one more best photo (the ones already best stay best)
//	{ id, also: false }  "Not best": no longer one of the best (a group always keeps at least one)
//	{ id, auto: true }   "Use score instead": forget the choices, the highest score decides
func (s *Server) postSimilarBest(w http.ResponseWriter, r *http.Request) error {
	body, err := readBody(w, r)
	if err != nil {
		return err
	}
	ids, err := photoIDs([]any{body["id"]})
	if err != nil {
		return fail(400, "Pick a photo")
	}
	id, ctx := ids[0], r.Context()
	pool, err := s.db.get(ctx)
	if err != nil {
		return err
	}
	row, err := one(ctx, pool, "SELECT similar_group FROM photos WHERE id = $1", id)
	if err != nil {
		return err
	}
	group := intPtr(row, "similar_group")
	if group == nil {
		return fail(404, "This photo is not in a group of similar photos")
	}
	also, asked := body["also"].(bool)
	if !asked {
		_, err = execSQL(ctx, pool, "UPDATE photos SET picked_best = (id = $1 AND NOT $2::boolean) WHERE similar_group = $3", id, body["auto"] == true, *group)
	} else {
		err = transaction(ctx, pool, func(tx pgx.Tx) error {
			// the best ones now: the picked photos, else the highest score (same order as similarPhotos)
			members, err := query(ctx, tx, `
				SELECT id, picked_best FROM photos WHERE similar_group = $1 AND preview_path IS NOT NULL
				ORDER BY picked_best DESC, best_score DESC NULLS LAST, file_size DESC NULLS LAST, id`, *group)
			if err != nil {
				return err
			}
			best := []int{}
			for i, m := range members {
				if boolOf(m, "picked_best") || (i == 0) {
					best = append(best, intOf(m, "id"))
				}
			}
			has := slices.Contains(best, id)
			switch {
			case also && !has:
				best = append(best, id)
			case !also && has && len(best) < 2:
				return fail(400, "A group needs at least one best photo. Make another one best first.")
			case !also && has:
				best = slices.DeleteFunc(best, func(b int) bool { return b == id })
			}
			_, err = execSQL(ctx, tx, "UPDATE photos SET picked_best = (id = ANY($2::int[])) WHERE similar_group = $1", *group, best)
			return err
		})
	}
	if err != nil {
		return err
	}
	return ok(w, J{"ok": true})
}

// before "Keep all best photos" asks: the numbers, files that cannot move, people left without a photo
func (s *Server) getSimilarPlan(w http.ResponseWriter, r *http.Request) error {
	client, err := queryInt(r, "client")
	if err != nil {
		return err
	}
	ctx := r.Context()
	pool, err := s.db.get(ctx)
	if err != nil {
		return err
	}
	found, err := similarPhotos(ctx, pool, client)
	if err != nil {
		return err
	}
	keep, rest := keepPlan(found.Groups)
	ids := column(rest, "id")
	files, err := query(ctx, pool, "SELECT id, path, client_file FROM photos WHERE id = ANY($1::int[])", ids)
	if err != nil {
		return err
	}
	missing := []J{}
	for _, f := range files {
		if reason := fileProblem(f); reason != "" { // the file that moves is the one in Clients/<Client>/<Event>/
			missing = append(missing, skippedPhoto(f, reason))
		}
	}
	// people whose every photo in this client would go to the backup, with those photos
	lost := []J{}
	if len(ids) > 0 {
		lost, err = query(ctx, pool, `
			SELECT f.person_cluster AS cluster, coalesce(nullif(pe.name, ''), 'Person ' || f.person_cluster) AS name,
			       json_agg(json_build_object('id', f.photo_id, 'bbox', f.bbox) ORDER BY p.taken_at, f.photo_id) AS photos
			FROM faces f JOIN photos p ON p.id = f.photo_id LEFT JOIN people pe ON pe.cluster = f.person_cluster
			WHERE p.client_id = $1 AND f.person_cluster IS NOT NULL
			GROUP BY f.person_cluster, pe.name
			HAVING bool_and(p.id = ANY($2::int[]))
			ORDER BY f.person_cluster`, client, ids)
		if err != nil {
			return err
		}
	}
	return ok(w, J{
		"groups": len(found.Groups), "inGroups": len(keep) + len(rest), "keep": len(keep), "move": len(rest),
		"left": groupsLeft(found.Groups), "missing": missing, "lostPeople": lost,
	})
}

func skippedPhoto(p J, reason string) J {
	file := cmp.Or(strOf(p, "client_file"), strOf(p, "path"))
	return J{"id": p["id"], "name": baseName(file), "path": file, "reason": reason}
}

// "Select all best photos": the suggested best photo of every group without a choice is accepted
func (s *Server) postSimilarAccept(w http.ResponseWriter, r *http.Request) error {
	body, err := readBody(w, r)
	if err != nil {
		return err
	}
	client, err := optInt(body["client"])
	if err != nil {
		return err
	}
	pool, err := s.db.get(r.Context())
	if err != nil {
		return err
	}
	found, err := similarPhotos(r.Context(), pool, client)
	if err != nil {
		return err
	}
	ids := []int{}
	for _, g := range found.Groups {
		if !g.picked() {
			ids = append(ids, column(g.best(), "id")...)
		}
	}
	if len(ids) > 0 {
		if _, err := execSQL(r.Context(), pool, "UPDATE photos SET picked_best = true WHERE id = ANY($1::int[])", ids); err != nil {
			return err
		}
	}
	return ok(w, J{"ok": true, "accepted": len(ids)})
}

// "Keep all best photos". Body: { client, count, confirm: true }. Only when every group has a best
// photo the user chose or accepted. count = the number of photos to move that the user confirmed:
// if the groups changed since, nothing is moved. A file that cannot be moved stays where it is and
// is named in "skipped". The rows, faces, ... are kept in similar_backups.snapshot (Restore on the
// Backup tab).
func (s *Server) postSimilarBackup(w http.ResponseWriter, r *http.Request) error {
	body, err := readBody(w, r)
	if err != nil {
		return err
	}
	clientID, err := optInt(body["client"])
	if err != nil {
		return err
	}
	if body["confirm"] != true {
		return fail(400, "Confirm before moving photos")
	}
	if clientID == nil {
		return fail(404, "Client not found")
	}
	ctx := r.Context()
	pool, err := s.db.get(ctx)
	if err != nil {
		return err
	}
	if _, err := needClient(ctx, pool, *clientID); err != nil {
		return err
	}
	if err := s.jobs.busy(clientID); err != nil {
		return err
	}
	found, err := similarPhotos(ctx, pool, clientID)
	if err != nil {
		return err
	}
	if left := groupsLeft(found.Groups); left > 0 {
		have := "have"
		if left == 1 {
			have = "has"
		}
		return fail(400, "%s still %s no best photo selected", plural(left, "group"), have)
	}
	_, rest := keepPlan(found.Groups)
	if len(rest) == 0 {
		return fail(400, "Nothing to move: every photo in the groups is a best photo")
	}
	if n, err := optInt(body["count"]); err != nil || n == nil || *n != len(rest) {
		return fail(409, "The groups changed (%d photos now, %s confirmed). Reload the page and try again.", len(rest), text(body["count"]))
	}

	moved := 0
	skipped := []J{}
	for _, m := range rest {
		photo, problem := s.moveToBackup(ctx, pool, intOf(m, "id"), backupSimilar, func(tx pgx.Tx, b backupMove) error {
			_, err := execSQL(ctx, tx, `
				INSERT INTO similar_backups (client_id, photo_id, group_id, original_path, backup_path, file_size, taken_at, companions, snapshot)
				VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb)`,
				*clientID, b.photo["id"], b.photo["similar_group"], b.photo["path"], b.dest, b.photo["file_size"], b.photo["taken_at"], b.companions, b.snapshot)
			return err
		})
		if problem != "" {
			skipped = append(skipped, skippedPhoto(photo, problem))
		} else {
			moved++
		}
	}
	s.sync.add(clientID) // People links of the moved photos, empty event folders
	count, err := one(ctx, pool, "SELECT count(*)::int AS n FROM similar_backups WHERE client_id = $1", *clientID)
	if err != nil {
		return err
	}
	return ok(w, J{"ok": len(skipped) == 0, "planned": len(rest), "moved": moved, "skipped": skipped, "backup": count["n"]})
}

// ---- Review: blurry photos and closed eyes ----

var keepColumn = map[string]string{"blurry": "keep_blurry", "eyes": "keep_eyes"} // tab -> column; also the allowed tabs

func reviewRequest(body J) (tab string, ids []int, err error) {
	tab = text(body["tab"])
	if keepColumn[tab] == "" {
		return "", nil, fail(400, "Unknown tab")
	}
	ids, err = photoIDs(body["ids"])
	return tab, ids, err
}

// Every checked photo with its scores. The page applies the thresholds itself, so moving a slider
// is instant. blink = the most closed eye of any main face (0 open, 1 closed).
func (s *Server) getReview(w http.ResponseWriter, r *http.Request) error {
	client, err := queryInt(r, "client")
	if err != nil {
		return err
	}
	pool, err := s.db.get(r.Context())
	if err != nil {
		return err
	}
	rows, err := query(r.Context(), pool, `
		SELECT p.id, p.path, p.client_id, c.name AS client_name, p.blur_score, p.blur_source,
		       p.keep_blurry, p.keep_eyes,
		       max(greatest(f.blink_left, f.blink_right)) AS blink,
		       (count(*) FILTER (WHERE f.eye_status = 'unreadable'))::int AS unreadable
		FROM photos p LEFT JOIN clients c ON c.id = p.client_id LEFT JOIN faces f ON f.photo_id = p.id
		WHERE p.quality_checked_at IS NOT NULL AND ($1::int IS NULL OR p.client_id = $1)
		GROUP BY p.id, c.name ORDER BY p.id`, client)
	if err != nil {
		return err
	}
	for _, p := range rows {
		p["name"] = baseName(strOf(p, "path"))
		delete(p, "path")
	}
	unchecked, err := one(r.Context(), pool, `SELECT count(*)::int AS n FROM photos
		WHERE quality_checked_at IS NULL AND ($1::int IS NULL OR client_id = $1)`, client)
	if err != nil {
		return err
	}
	return ok(w, J{"unchecked": unchecked["n"], "photos": rows})
}

// "Keep": the result was wrong. Body: { tab, ids, keep } (keep: false undoes it).
func (s *Server) postReviewKeep(w http.ResponseWriter, r *http.Request) error {
	body, err := readBody(w, r)
	if err != nil {
		return err
	}
	tab, ids, err := reviewRequest(body)
	if err != nil {
		return err
	}
	pool, err := s.db.get(r.Context())
	if err != nil {
		return err
	}
	n, err := execSQL(r.Context(), pool, "UPDATE photos SET "+keepColumn[tab]+" = $1 WHERE id = ANY($2::int[])", body["keep"] != false, ids)
	if err != nil {
		return err
	}
	return ok(w, J{"ok": true, "updated": n})
}

// Move photos to Backup/Blur/ (closed eyes too). Nothing is ever deleted: the file is moved
// unchanged and review_backups remembers where it came from. Body: { tab, ids, confirm: true };
// the page only sends confirm after the user said yes.
func (s *Server) postReviewMove(w http.ResponseWriter, r *http.Request) error {
	body, err := readBody(w, r)
	if err != nil {
		return err
	}
	tab, ids, err := reviewRequest(body)
	if err != nil {
		return err
	}
	if body["confirm"] != true {
		return fail(400, "Confirm before moving photos")
	}
	ctx := r.Context()
	pool, err := s.db.get(ctx)
	if err != nil {
		return err
	}
	photos, err := query(ctx, pool, "SELECT id, path, client_id FROM photos WHERE id = ANY($1::int[]) ORDER BY id", ids)
	if err != nil {
		return err
	}
	if len(photos) == 0 {
		return fail(404, "These photos were already moved")
	}
	for _, p := range photos {
		if err := s.jobs.busy(intPtr(p, "client_id")); err != nil {
			return err
		}
	}
	moved := []int{}
	skipped := []string{}
	for _, p := range photos {
		id := intOf(p, "id")
		_, problem := s.moveToBackup(ctx, pool, id, backupReview, func(tx pgx.Tx, b backupMove) error {
			_, err := execSQL(ctx, tx, `INSERT INTO review_backups (client_id, original_path, backup_path, file_size, reason, photo_id, snapshot, companions)
				VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb)`,
				b.photo["client_id"], b.photo["path"], b.dest, b.photo["file_size"], tab, b.photo["id"], b.snapshot, b.companions)
			return err
		})
		if problem != "" {
			skipped = append(skipped, baseName(strOf(p, "path"))+": "+problem)
		} else {
			moved = append(moved, id)
		}
	}
	for _, p := range photos {
		s.sync.add(intPtr(p, "client_id"))
	}
	return ok(w, J{"ok": len(skipped) == 0, "moved": moved, "skipped": skipped})
}

// ---- Duplicates ----

type duplicateGroup struct {
	id      int
	members []J
}

// groupRows keeps the order of the rows, which are sorted by group_id.
func groupRows(rows []J) []duplicateGroup {
	out := []duplicateGroup{}
	for _, r := range rows {
		id := intOf(r, "group_id")
		if n := len(out); n == 0 || out[n-1].id != id {
			out = append(out, duplicateGroup{id: id})
		}
		g := &out[len(out)-1]
		g.members = append(g.members, r)
	}
	return out
}

func (s *Server) getDuplicates(w http.ResponseWriter, r *http.Request) error {
	client, err := queryInt(r, "client")
	if err != nil {
		return err
	}
	pool, err := s.db.get(r.Context())
	if err != nil {
		return err
	}
	rows, err := query(r.Context(), pool, `
		SELECT d.group_id, p.id, p.path, p.file_size, p.width, p.height, p.taken_at, p.sha256, p.client_id
		FROM duplicates d JOIN photos p ON p.id = d.photo_id
		WHERE $1::int IS NULL OR d.group_id IN (
		  SELECT d2.group_id FROM duplicates d2 JOIN photos p2 ON p2.id = d2.photo_id WHERE p2.client_id = $1)
		ORDER BY d.group_id, p.file_size DESC NULLS LAST, p.id`, client)
	if err != nil {
		return err
	}
	out := []J{}
	for _, g := range groupRows(rows) {
		if len(g.members) < 2 {
			continue // the others already moved to backup: no longer a duplicate
		}
		exact, timed := true, 0
		first, last := math.Inf(1), math.Inf(-1)
		for _, m := range g.members {
			m["name"] = baseName(strOf(m, "path"))
			exact = exact && m["sha256"] == g.members[0]["sha256"]
			if t, is := parseTime(m["taken_at"]); is {
				timed++
				first, last = math.Min(first, float64(t.UnixMilli())), math.Max(last, float64(t.UnixMilli()))
			}
		}
		var apart any
		if timed == len(g.members) {
			apart = (last - first) / 1000
		}
		// members[0] is the largest file: kept unless the user picks another
		out = append(out, J{"group_id": g.id, "exact": exact, "seconds_apart": apart, "members": g.members})
	}
	return ok(w, out)
}

// Review one duplicate group: keep the ticked photos (body { keep: id | [ids] }) and move the
// others to Backup/Duplicate/, or keep them all ({ keep: 'all' }: the group is just dismissed).
func (s *Server) postDuplicatesResolve(w http.ResponseWriter, r *http.Request) error {
	group, err := pathInt(r, "group")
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
	members, err := query(ctx, pool, `SELECT p.id, p.path, p.client_id
		FROM duplicates d JOIN photos p ON p.id = d.photo_id WHERE d.group_id = $1`, group)
	if err != nil {
		return err
	}
	if len(members) < 2 {
		return fail(404, "This group was already reviewed")
	}
	for _, m := range members {
		if err := s.jobs.busy(intPtr(m, "client_id")); err != nil {
			return err
		}
	}
	ids := column(members, "id")
	keep := ids
	if body["keep"] != "all" {
		ticked := body["keep"]
		if list(ticked) == nil {
			ticked = []any{ticked}
		}
		keep, err = photoIDs(ticked)
		if err != nil || slices.ContainsFunc(keep, func(id int) bool { return !slices.Contains(ids, id) }) {
			return fail(400, "Tick at least one photo to keep")
		}
	}
	if len(keep) == len(ids) {
		if _, err := execSQL(ctx, pool, "DELETE FROM duplicates WHERE group_id = $1", group); err != nil {
			return err
		}
		return ok(w, J{"ok": true, "moved": 0})
	}
	moved, skipped, err := s.moveDuplicates(ctx, pool, group, members, keep)
	if err != nil {
		return err
	}
	answer := J{"ok": len(skipped) == 0, "moved": moved, "skipped": skipped}
	if len(skipped) > 0 {
		answer["error"] = "Could not move: " + strings.Join(skipped, "; ")
	}
	return ok(w, answer)
}

// moveDuplicates moves the members of one group that are not in keep to Backup/Duplicate/; the row,
// faces, ... are kept in duplicate_backups.snapshot (Restore on the Backup tab).
func (s *Server) moveDuplicates(ctx context.Context, pool *pgxpool.Pool, group int, members []J, keep []int) (int, []string, error) {
	moved := 0
	skipped := []string{}
	for _, m := range members {
		id := intOf(m, "id")
		if slices.Contains(keep, id) {
			continue
		}
		_, problem := s.moveToBackup(ctx, pool, id, backupDuplicates, func(tx pgx.Tx, b backupMove) error {
			_, err := execSQL(ctx, tx, `INSERT INTO duplicate_backups (client_id, original_path, backup_path, file_size, photo_id, snapshot, companions)
				VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)`,
				b.photo["client_id"], b.photo["path"], b.dest, b.photo["file_size"], b.photo["id"], b.snapshot, b.companions)
			return err
		})
		if problem != "" {
			skipped = append(skipped, baseName(strOf(m, "path"))+": "+problem)
		} else {
			moved++
		}
	}
	for _, m := range members {
		s.sync.add(intPtr(m, "client_id"))
	}
	if len(skipped) == 0 {
		if _, err := execSQL(ctx, pool, "DELETE FROM duplicates WHERE group_id = $1", group); err != nil {
			return moved, skipped, err
		}
	}
	return moved, skipped, nil
}

// Settings > "Move all duplicates to backup" with Apply: every group keeps its largest file.
func (s *Server) moveAllDuplicates(ctx context.Context) (int, []string, error) {
	moved, skipped := 0, []string{}
	pool, err := s.db.get(ctx)
	if err != nil {
		return 0, nil, err
	}
	rows, err := query(ctx, pool, `
		SELECT d.group_id, p.id, p.path, p.client_id
		FROM duplicates d JOIN photos p ON p.id = d.photo_id
		ORDER BY d.group_id, p.file_size DESC NULLS LAST, p.id`)
	if err != nil {
		return 0, nil, err
	}
	for _, g := range groupRows(rows) {
		if len(g.members) < 2 {
			continue
		}
		n, skip, err := s.moveDuplicates(ctx, pool, g.id, g.members, []int{intOf(g.members[0], "id")})
		moved += n
		skipped = append(skipped, skip...)
		if err != nil {
			return moved, skipped, err
		}
	}
	return moved, skipped, nil
}
