package api

// Search by face: the face worker (ai/face_worker.py), the stored fingerprints in memory, and the
// request handlers.
//
// A photo the user gives is sent to ai/face_worker.py (same face engine as scan_faces.py), which
// returns a fingerprint per face. Each fingerprint is compared with every stored face (cosine
// similarity = dot product of unit vectors). Bands match ai/face_engine.py.
//
// A look-alike stranger can come close to ONE photo of a person, but not to all of them. So the
// score of each face is the average of:
//   - its similarity to the searched face, and
//   - its similarity to the average of the confident matches (>= seedMatch, which also agree with each other).
//
// Measured on real photos: real matches 0.81-0.94 -> 0.89+, closest strangers 0.77 -> 0.76.

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	strongMatch   = 0.82
	possibleMatch = 0.70
	seedMatch     = 0.80
)

type vector []float32

func dot(a, b vector) float64 {
	s := 0.0
	for i := range min(len(a), len(b)) {
		s += float64(a[i]) * float64(b[i])
	}
	return s
}

func (v vector) normalize() vector {
	if n := math.Sqrt(dot(v, v)); n > 0 {
		for i := range v {
			v[i] = float32(float64(v[i]) / n)
		}
	}
	return v
}

// average direction of some faces
func centre(faces []*storedFace) vector {
	out := make(vector, len(faces[0].v))
	for _, f := range faces {
		for i := range min(len(out), len(f.v)) {
			out[i] += f.v[i]
		}
	}
	return out.normalize()
}

type storedFace struct {
	id, photoID       int
	bbox              any
	cluster, clientID *int
	v                 vector
}

type workerAnswer struct {
	Ready  bool
	ID     int
	Error  any
	Width  int
	Height int
	Faces  []struct {
		Box       []float64
		Prob      float64
		Embedding []float32
	}
}

// worker is one running face_worker.py: a line of JSON in, a line of JSON out.
type worker struct {
	stdin io.WriteCloser
	ready chan struct{} // closed when the models are loaded
	gone  chan struct{} // closed when it stopped; err says why
	err   error

	mu      sync.Mutex
	nextID  int
	pending map[int]chan workerAnswer
}

type savedQuery struct {
	faces []vector
	at    time.Time
}

type faceSearch struct {
	s *Server

	mu       sync.Mutex
	worker   *worker
	lastUsed time.Time             // the last search (memory saver: the worker stops when idle)
	queries  map[string]savedQuery // uploaded photos: token -> faces (kept for an hour, at most 20)

	indexMu sync.Mutex
	key     string // changes when the faces table changes
	faces   []*storedFace
}

func (f *faceSearch) startWorker() *worker {
	w := &worker{ready: make(chan struct{}), gone: make(chan struct{}), pending: map[int]chan workerAnswer{}}
	out := &lineWriter{fn: func(line string) {
		var a workerAnswer
		if json.Unmarshal([]byte(line), &a) != nil {
			return
		}
		if a.Ready {
			close(w.ready)
			return
		}
		w.mu.Lock()
		defer w.mu.Unlock()
		if ch, found := w.pending[a.ID]; found {
			delete(w.pending, a.ID)
			ch <- a
		}
	}}
	var stderr tailBuffer
	cmd := f.s.python(context.Background(), f.s.cfg.AIDir, []string{"face_worker.py"}, "PYTHONUNBUFFERED=1")
	cmd.Stdout, cmd.Stderr = out, &stderr
	stdin, err := cmd.StdinPipe()
	if err == nil {
		w.stdin = stdin
		err = start(cmd)
	}
	go func() {
		why := ""
		if err != nil {
			why = err.Error()
		} else {
			_ = cmd.Wait()
			why = fmt.Sprintf("the face worker stopped (exit code %d)", cmd.ProcessState.ExitCode())
		}
		f.mu.Lock()
		if f.worker == w {
			f.worker = nil // the next search starts a new one
		}
		f.mu.Unlock()
		w.err = fmt.Errorf("Face search could not run: %s. %s", why, stderr.lastLines(3)) //nolint:staticcheck // shown to the user
		close(w.gone)
	}()
	return w
}

// tailBuffer keeps the end of what a program printed.
type tailBuffer struct {
	mu  sync.Mutex
	buf []byte
}

func (t *tailBuffer) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.buf = append(t.buf, p...)
	if n := len(t.buf) - 16<<10; n > 0 {
		t.buf = bytes.Clone(t.buf[n:])
	}
	return len(p), nil
}

func (t *tailBuffer) lastLines(n int) string {
	t.mu.Lock()
	defer t.mu.Unlock()
	lines := strings.Split(strings.TrimSpace(string(t.buf)), "\n")
	return strings.Join(lines[max(0, len(lines)-n):], " ")
}

func (f *faceSearch) getWorker() *worker {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.worker == nil {
		f.worker = f.startWorker()
	}
	f.lastUsed = time.Now()
	return f.worker
}

// warmUp starts the worker at server start, so the first "Search by face" does not wait for it.
// With the memory saver (cfg.MemorySaver) it starts at the first search instead, and stops again
// after cfg.FaceIdle without a search: its face models take about 0.5 GB.
func (f *faceSearch) warmUp() {
	if f.s.cfg.MemorySaver {
		log.Println("Memory saver: face search starts at the first search")
		go f.stopWhenIdle()
		return
	}
	w := f.getWorker()
	select {
	case <-w.ready:
		log.Println("Face search ready")
	case <-w.gone:
		log.Println(w.err)
	}
}

func (f *faceSearch) stopWhenIdle() {
	for range time.Tick(time.Minute) {
		f.mu.Lock()
		w := f.worker
		if w != nil && time.Since(f.lastUsed) > f.s.cfg.FaceIdle {
			w.mu.Lock()
			busy := len(w.pending) > 0
			w.mu.Unlock()
			if !busy {
				f.worker = nil
				_ = w.stdin.Close() // face_worker.py ends when its input closes
				log.Println("Face search stopped (no search for a while): it starts again at the next one")
			}
		}
		f.mu.Unlock()
	}
}

func (f *faceSearch) find(file string) (workerAnswer, error) {
	w := f.getWorker()
	select {
	case <-w.ready: // first time: the face models load (some seconds)
	case <-w.gone:
		return workerAnswer{}, w.err
	}
	ch := make(chan workerAnswer, 1)
	w.mu.Lock()
	w.nextID++
	id := w.nextID
	w.pending[id] = ch
	line, err := toJSON(J{"id": id, "path": file})
	if err == nil {
		_, err = w.stdin.Write(append(line, '\n'))
	}
	w.mu.Unlock()
	if err != nil {
		select {
		case <-w.gone:
			return workerAnswer{}, w.err
		case <-time.After(time.Second):
			return workerAnswer{}, err
		}
	}
	select {
	case a := <-ch:
		return a, nil
	case <-w.gone:
		return workerAnswer{}, w.err
	}
}

// stored returns every stored fingerprint, kept in memory until the faces table changes.
func (f *faceSearch) stored(ctx context.Context, q querier) ([]*storedFace, error) {
	f.indexMu.Lock()
	defer f.indexMu.Unlock()
	sig, err := one(ctx, q, `SELECT count(*)::int AS n, coalesce(max(id), 0)::int AS m,
		coalesce(sum(person_cluster), 0)::bigint AS s FROM faces WHERE embedding IS NOT NULL`)
	if err != nil {
		return nil, err
	}
	key := fmt.Sprintf("%v-%v-%v", sig["n"], sig["m"], sig["s"])
	if f.key == key {
		return f.faces, nil
	}
	rows, err := query(ctx, q, `
		SELECT f.id, f.photo_id, f.bbox, f.person_cluster, f.embedding, p.client_id
		FROM faces f JOIN photos p ON p.id = f.photo_id WHERE f.embedding IS NOT NULL`)
	if err != nil {
		return nil, err
	}
	faces := make([]*storedFace, 0, len(rows))
	for _, r := range rows {
		nums, _ := r["embedding"].([]float64)
		v := make(vector, len(nums))
		for i, n := range nums {
			v[i] = float32(n)
		}
		faces = append(faces, &storedFace{intOf(r, "id"), intOf(r, "photo_id"), r["bbox"], intPtr(r, "person_cluster"), intPtr(r, "client_id"), v.normalize()})
	}
	f.key, f.faces = key, faces
	return faces, nil
}

func (f *faceSearch) keep(faces []vector) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	oldest, oldestAt := "", time.Now()
	for t, q := range f.queries {
		if time.Since(q.at) > time.Hour {
			delete(f.queries, t)
		} else if q.at.Before(oldestAt) {
			oldest, oldestAt = t, q.at
		}
	}
	if len(f.queries) >= 20 {
		delete(f.queries, oldest)
	}
	token := newID() + newID()
	f.queries[token] = savedQuery{faces, time.Now()}
	return token
}

func (s *Server) postFaceSearchUpload(w http.ResponseWriter, r *http.Request) error {
	data, err := readUpload(w, r, "image/", 80<<20)
	if err != nil {
		return err
	}
	if len(data) == 0 {
		return fail(400, "Send a photo (JPG or PNG)")
	}
	ext := cmp.Or(map[string]string{"image/png": ".png", "image/webp": ".webp", "image/bmp": ".bmp"}[r.Header.Get("Content-Type")], ".jpg")
	file := filepath.Join(os.TempDir(), "photo-sorter-query-"+newID()+ext)
	if err := os.WriteFile(file, data, 0o600); err != nil {
		return err
	}
	defer removeFile(file)
	answer, err := s.faces.find(file)
	if err != nil {
		return err
	}
	if truthy(answer.Error) {
		return fail(400, "Could not read this photo (%s)", text(answer.Error))
	}
	vectors := []vector{}
	faces := []J{}
	for i, f := range answer.Faces {
		box := []int{}
		for _, n := range f.Box {
			box = append(box, int(math.Round(n)))
		}
		vectors = append(vectors, f.Embedding)
		faces = append(faces, J{"index": i, "box": box, "prob": f.Prob})
	}
	return ok(w, J{"token": s.faces.keep(vectors), "width": answer.Width, "height": answer.Height, "faces": faces})
}

// searchedFace: { token, face } (an uploaded photo's face), { faceId } (a stored face) or
// { cluster } (a person: the average of their faces).
func (s *Server) searchedFace(body J, faces []*storedFace) (face vector, person *int, err error) {
	switch {
	case truthy(body["token"]):
		s.faces.mu.Lock()
		q, found := s.faces.queries[text(body["token"])]
		s.faces.mu.Unlock()
		if !found {
			return nil, nil, fail(410, "This search has expired. Choose the photo again.")
		}
		i, err := optInt(body["face"])
		if err != nil {
			return nil, nil, err
		}
		n := 0
		if i != nil {
			n = *i
		}
		if n < 0 || n >= len(q.faces) {
			return nil, nil, fail(400, "Pick a face")
		}
		return q.faces[n], nil, nil
	case truthy(body["faceId"]):
		id, err := optInt(body["faceId"])
		if err != nil {
			return nil, nil, err
		}
		i := slices.IndexFunc(faces, func(f *storedFace) bool { return f.id == *id })
		if i < 0 {
			return nil, nil, fail(404, "Face not found")
		}
		return faces[i].v, nil, nil
	case truthy(body["cluster"]):
		cluster, err := optInt(body["cluster"])
		if err != nil {
			return nil, nil, err
		}
		own := []*storedFace{}
		for _, f := range faces {
			if same(f.cluster, cluster) {
				own = append(own, f)
			}
		}
		if len(own) == 0 {
			return nil, nil, fail(404, "Person not found")
		}
		return centre(own), cluster, nil
	}
	return nil, nil, fail(400, "Choose a photo or a person")
}

// scoreFaces returns the score of every face and how many confident matches confirmed the person.
func scoreFaces(face vector, faces []*storedFace) (scores []float64, confirmedBy int) {
	// 1. similarity to the searched face
	scores = make([]float64, len(faces))
	near := []*storedFace{}
	for i, f := range faces {
		scores[i] = dot(face, f.v)
		if scores[i] >= seedMatch {
			near = append(near, f)
		}
	}
	// 2. confident matches that also agree with each other confirm the person
	if len(near) < 2 {
		return scores, 0
	}
	seed := []*storedFace{}
	for _, a := range near {
		sum := 0.0
		for _, b := range near {
			if a != b {
				sum += dot(a.v, b.v)
			}
		}
		if sum/float64(len(near)-1) >= seedMatch {
			seed = append(seed, a)
		}
	}
	if len(seed) < 2 {
		return scores, 0
	}
	c := centre(seed)
	for i, f := range faces {
		scores[i] = (scores[i] + dot(c, f.v)) / 2
	}
	return scores, len(seed)
}

// Find a face everywhere (body: see searchedFace).
func (s *Server) postFaceSearch(w http.ResponseWriter, r *http.Request) error {
	body, err := readBody(w, r)
	if err != nil {
		return err
	}
	ctx := r.Context()
	pool, err := s.db.get(ctx)
	if err != nil {
		return err
	}
	faces, err := s.faces.stored(ctx, pool)
	if err != nil {
		return err
	}
	face, person, err := s.searchedFace(body, faces)
	if err != nil {
		return err
	}
	scores, confirmedBy := scoreFaces(face, faces)

	// best matching face per photo
	type hit struct {
		*storedFace
		score float64
	}
	best := map[int]hit{}
	for i, f := range faces {
		if cur, found := best[f.photoID]; scores[i] >= possibleMatch && (!found || scores[i] > cur.score) {
			best[f.photoID] = hit{f, scores[i]}
		}
	}
	hits := []hit{}
	for _, h := range best {
		hits = append(hits, h)
	}
	slices.SortFunc(hits, func(a, b hit) int { return cmp.Or(cmp.Compare(b.score, a.score), cmp.Compare(a.photoID, b.photoID)) })
	hits = hits[:min(len(hits), 1000)]
	ids := []int{}
	for _, h := range hits {
		ids = append(ids, h.photoID)
	}
	rows, err := query(ctx, pool, `
		SELECT p.id, p.path, p.client_file, p.taken_at, c.name AS client_name, e.label AS event_label
		FROM photos p LEFT JOIN clients c ON c.id = p.client_id LEFT JOIN events e ON e.id = p.event_id
		WHERE p.id = ANY($1::int[])`, ids)
	if err != nil {
		return err
	}
	info := map[int]J{}
	for _, p := range rows {
		info[intOf(p, "id")] = p
	}
	rows, err = query(ctx, pool, "SELECT cluster, name FROM people")
	if err != nil {
		return err
	}
	names := map[int]any{}
	for _, p := range rows {
		names[intOf(p, "cluster")] = p["name"]
	}

	results := []J{}
	for _, h := range hits {
		p := info[h.photoID]
		if p == nil {
			continue
		}
		var name, sortedFolder any
		if h.cluster != nil {
			name = names[*h.cluster]
		}
		if file := strOf(p, "client_file"); exists(file) {
			sortedFolder = filepath.Dir(file) // Clients/<Client>/<Event>/
		}
		results = append(results, J{
			"photo_id": h.photoID, "face_id": h.id, "bbox": h.bbox,
			"similarity": math.Round(h.score*1000) / 1000, "strong": h.score >= strongMatch,
			"same_person": person != nil && same(h.cluster, person),
			"cluster":     h.cluster, "person_name": name,
			"client_id": h.clientID, "client_name": p["client_name"], "event_label": p["event_label"], "taken_at": p["taken_at"],
			"name": baseName(strOf(p, "path")), "folder": filepath.Dir(strOf(p, "path")), "sorted_folder": sortedFolder,
		})
	}
	return ok(w, J{"strong": strongMatch, "possible": possibleMatch, "searched": len(faces), "confirmedBy": confirmedBy, "results": results})
}
