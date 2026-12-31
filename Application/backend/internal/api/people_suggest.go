package api

// People that may be one person: merge suggestions on a client's People tab.
//
// ai/cluster_faces.py merges two people by itself when their average faces (person_anchors) are
// 0.78 alike or more. Pairs a little below that are often still one person (side view, glasses,
// a child grown older): those from suggestLimit up are shown, most alike first, with how many
// photos both are in (two faces in one photo are usually two people). "Same person" uses the
// normal merge; "Not the same" is kept in person_not_same and the pair is not shown again.

import (
	"context"
	"net/http"
	"sort"
)

const (
	suggestLimit = 0.70 // the least likeness of two average faces to suggest them
	suggestMax   = 30   // pairs shown at most
)

type personPair struct {
	A          int     `json:"a"`
	B          int     `json:"b"`
	Similarity float64 `json:"similarity"`
	Shared     int     `json:"shared"`
}

// suggestPairs: pairs of people at least limit alike (the most alike of their average faces), most
// alike first. anchors: person -> average faces (length 1); skip: pairs not to suggest (a < b).
func suggestPairs(anchors map[int][]vector, skip map[[2]int]bool, limit float64) []personPair {
	ids := make([]int, 0, len(anchors))
	for id := range anchors {
		ids = append(ids, id)
	}
	sort.Ints(ids)
	out := []personPair{}
	for i, a := range ids {
		for _, b := range ids[i+1:] {
			if skip[[2]int{a, b}] {
				continue
			}
			best := -1.0
			for _, va := range anchors[a] {
				for _, vb := range anchors[b] {
					best = max(best, dot(va, vb))
				}
			}
			if best >= limit {
				out = append(out, personPair{A: a, B: b, Similarity: float64(int(best*1000+0.5)) / 1000})
			}
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].Similarity > out[j].Similarity })
	return out
}

func (s *Server) getPeopleSuggestions(w http.ResponseWriter, r *http.Request) error {
	client, err := pathInt(r, "id")
	if err != nil {
		return err
	}
	ctx := r.Context()
	pool, err := s.db.get(ctx)
	if err != nil {
		return err
	}
	// people with faces on photos that are not in a backup (the People tab shows the same)
	rows, err := query(ctx, pool, `
		SELECT a.cluster, a.embedding FROM person_anchors a JOIN persons s USING (cluster)
		WHERE s.client_id = $1 AND EXISTS (SELECT 1 FROM faces f WHERE f.person_cluster = a.cluster)`, client)
	if err != nil {
		return err
	}
	anchors := map[int][]vector{}
	for _, row := range rows {
		nums, _ := row["embedding"].([]float64)
		v := make(vector, len(nums))
		for i, n := range nums {
			v[i] = float32(n)
		}
		anchors[intOf(row, "cluster")] = append(anchors[intOf(row, "cluster")], v.normalize())
	}
	dismissed, err := query(ctx, pool, `SELECT a, b FROM person_not_same n JOIN persons s ON s.cluster = n.a WHERE s.client_id = $1`, client)
	if err != nil {
		return err
	}
	skip := map[[2]int]bool{}
	for _, d := range dismissed {
		skip[[2]int{intOf(d, "a"), intOf(d, "b")}] = true
	}
	pairs, err := countShared(ctx, pool, suggestPairs(anchors, skip, suggestLimit))
	if err != nil {
		return err
	}
	if len(pairs) > suggestMax {
		pairs = pairs[:suggestMax]
	}
	w.Header().Set("Cache-Control", "no-store")
	return ok(w, J{"pairs": pairs, "limit": suggestLimit})
}

// countShared fills in how many photos both people of each pair are in, and leaves out pairs that
// are together in many photos: more than 2 and more than a tenth of the smaller one's photos is two
// people standing side by side, however alike they look.
func countShared(ctx context.Context, q querier, pairs []personPair) ([]personPair, error) {
	out := pairs[:0]
	for _, pair := range pairs {
		row, err := one(ctx, q, `SELECT
			(SELECT count(DISTINCT a.photo_id) FROM faces a JOIN faces b ON b.photo_id = a.photo_id
			   WHERE a.person_cluster = $1 AND b.person_cluster = $2)::int AS shared,
			least((SELECT count(DISTINCT photo_id) FROM faces WHERE person_cluster = $1),
			      (SELECT count(DISTINCT photo_id) FROM faces WHERE person_cluster = $2))::int AS smaller`, pair.A, pair.B)
		if err != nil {
			return nil, err
		}
		pair.Shared = intOf(row, "shared")
		if !twoPeople(pair.Shared, intOf(row, "smaller")) {
			out = append(out, pair)
		}
	}
	return out, nil
}

func twoPeople(shared, smaller int) bool { return shared > 2 && shared*10 > smaller }

func (s *Server) postPersonNotSame(w http.ResponseWriter, r *http.Request) error {
	from, err := pathInt(r, "cluster")
	if err != nil {
		return err
	}
	body, err := readBody(w, r)
	if err != nil {
		return err
	}
	n, valid := number(body["other"])
	other := int(n)
	if !valid || float64(other) != n || other == from {
		return fail(400, "Choose the other person")
	}
	a, b := min(from, other), max(from, other)
	ctx := r.Context()
	pool, err := s.db.get(ctx)
	if err != nil {
		return err
	}
	both, err := query(ctx, pool, "SELECT client_id FROM persons WHERE cluster IN ($1, $2)", a, b)
	if err != nil {
		return err
	}
	if len(both) != 2 {
		return fail(404, "Person not found. Reload the page.")
	}
	if !same(intPtr(both[0], "client_id"), intPtr(both[1], "client_id")) {
		return fail(400, "These two people are from different clients")
	}
	if _, err := execSQL(ctx, pool, "INSERT INTO person_not_same (a, b) VALUES ($1, $2) ON CONFLICT DO NOTHING", a, b); err != nil {
		return err
	}
	return ok(w, J{"ok": true})
}
