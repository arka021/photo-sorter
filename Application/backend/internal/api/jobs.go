package api

// The running job: an import (all steps for one client), an export or single pipeline steps, run
// as Python child processes, with progress for the browser.
//
// One job at a time. Its state lives in Jobs; an IMPORT is also written to the import_jobs table
// about once a second, so a closed tab, a refresh or a restart of this server never loses it, and
// a paused import can be resumed later.
//
// The Python scripts report progress with machine-readable lines (ai/progress.py):
//
//	PROGRESS<TAB>{done, total, bytes, file, errors}   at most every 0.5 s
//	PHOTOS<TAB>[{id, name, status}]                    photos whose preview is on disk now
//	PRESCAN<TAB>{files_total, photos_total, ...}       before an import (ai/prescan.py)
//
// From these the server works out speed (average of the last few seconds) and time left.

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

type step struct {
	ID          string `json:"id"`
	Script      string `json:"script"`
	Title       string `json:"title"`
	Detail      string `json:"detail"`
	NeedsFolder bool   `json:"needsFolder,omitempty"`
	CanApply    bool   `json:"canApply,omitempty"`
}

var steps = []step{
	{ID: "backup", Script: "backup_db.py", Title: "Backing up the database", Detail: "Save a copy of the database to Data/db-backups/auto-<date>.dump (pg_dump) before anything changes. The last 7 automatic copies are kept (DB_BACKUP_KEEP); copies you made yourself are never removed. Also runs once a day while the app is open."},
	{ID: "scan", Script: "scan_exif.py", Title: "Reading photo details", Detail: "Read EXIF (date, camera, size) of every JPG/RAW in a folder and register a client.", NeedsFolder: true},
	{ID: "analyze", Script: "analyze_photos.py", Title: "Making small previews", Detail: "Read each new original once: SHA-256, an upright 1600 px work copy (draft decoding), a 512 px preview and pHash from it."},
	{ID: "duplicates", Script: "find_duplicates.py", Title: "Finding duplicates", Detail: "Inside each client: group exact copies (same SHA-256) and look-alikes (pHash distance 8 or less, multi-index hashing)."},
	{ID: "remove", Script: "remove_duplicates.py", Title: "Move all duplicates to backup", Detail: "Keep the largest file in each group, move the rest to the client's Backup/Duplicate folder (Restore on the Backup tab). Without Apply it only lists them.", CanApply: true},
	{ID: "events", Script: "group_events.py", Title: "Grouping into events", Detail: "Split each client's photos into events wherever there is a gap of more than 3 hours."},
	{ID: "classify", Script: "classify_events.py", Title: "Sorting into folders", Detail: `CLIP looks at every photo and puts it into a folder by what is in it: first the main type (marriage, travel, birthday, stage show, family, ...), then the sub-folder (marriage/gaye holud, marriage/wedding, travel/river, ...). Photos it is not sure about go into "unsorted" (main type unclear) or "review" (sub-folder unclear), never into the closest folder. Folders and limits are in ai/folder_rules.json; every photo's scores are written to Data/reports/folders-<client>.csv. Photos you moved by hand stay where you put them.`},
	{ID: "faces", Script: "scan_faces.py", Title: "Finding faces", Detail: "Find clear faces in the 1600 px work copy of each photo, never the original (MTCNN, 95% sure or more) and store a fingerprint (FaceNet)."},
	{ID: "cluster", Script: "cluster_faces.py", Title: "Grouping people", Detail: "Faces with similar fingerprints become the same person; two faces in one photo never do. People keep their number, name and guest."},
	{ID: "guests", Script: "../guest_app/link_guests.py", Title: "Linking guests", Detail: "Look again for guests (Guest QR) that no person was found for yet. A clear match gets the guest's name; the rest waits on the Guests page."},
	{ID: "quality", Script: "quality_check.py", Title: "Checking blur and eyes", Detail: `Score how sharp each photo is (OpenCV) and whether eyes are closed (MediaPipe), for the Review page. Run it again after "Finding faces".`},
	{ID: "similar", Script: "group_similar.py", Title: "Picking the best photos", Detail: `Group burst shots (alike and at most 5 seconds apart, or the same picture by a small CLIP model and at most a minute apart; without a capture time: almost the same picture) and score them: sharpness, then open eyes, then exposure. Your own "Make best" choices are kept.`},
	{ID: "tune", Script: "tune_folders.py", Title: "Suggest folder limits", Detail: `Learn from the photos you moved to another folder by hand: compares the model's scores with your choice and suggests limits for ai/folder_rules.json (also written to Data/reports/folder-tuning.txt). Changes nothing.`},
	{ID: "organize", Script: "client_folders.py", Title: "Building client folders", Detail: "Clients/<client>/<event>/: hard links from the same drive, checked copies from another drive (free space checked first); People/<person>/ as hard links. The source files are only read."},
}

var importSteps = []string{"backup", "scan", "analyze", "duplicates", "events", "classify", "faces", "cluster", "guests", "quality", "similar", "organize"}

// "Run all" in Settings for every client: everything except scan (needs a folder) and moving duplicates
var runAllSteps = slices.DeleteFunc(slices.Clone(importSteps), func(id string) bool { return id == "scan" })

// after these steps run alone (Settings > Advanced), the client folders are brought up to date too,
// so Clients/<client>/ matches what the app shows
var updatesFolders = []string{"events", "classify", "cluster"}

func findStep(id string) (step, bool) {
	i := slices.IndexFunc(steps, func(s step) bool { return s.ID == id })
	if i < 0 {
		return step{}, false
	}
	return steps[i], true
}

const (
	speedWindow = 8 * time.Second // speed = average over the last 8 seconds (no jumping numbers)
	maxLog      = 5000
)

// task is one script of a job. args gets the client id, which an import only knows after its scan
// step; check (optional) looks for a problem after the script ended well.
type task struct {
	id, label string
	args      func(client *int) []string
	check     func(client *int) string
}

func fixedArgs(args ...string) func(*int) []string { return func(*int) []string { return args } }

type stepState struct {
	ID    string `json:"id"`
	Label string `json:"label"`
	State string `json:"state"` // waiting, running, done, failed
}

type sample struct {
	at          time.Time
	done, bytes float64
}

type jobMeta struct {
	kind, title string
	clientID    *int
	clientName  any

	// imports only
	importID      int
	folder        any
	startIndex    int // begin there (Resume); the steps before it are shown as done
	prescan       J
	bytesDone     float64
	errors        int
	activeSeconds float64
	startedAt     string
}

type jobState struct {
	jobMeta
	running     bool
	step        any
	steps       []stepState
	stepIndex   int
	done, total float64
	photoCount  float64
	result      any
	err         any
	endedAt     any
	exitCode    any
	log         []string
	proc        *os.Process

	stopped, pausing, cancelling bool

	status      any
	currentFile any
	stepErrors  int
	samples     []sample
	activeSince time.Time // zero while nothing runs
	summary     any
	structured  bool // this step prints PROGRESS lines
}

type Jobs struct {
	s *Server

	mu        sync.Mutex // guards everything below; methods named ...Locked need it held
	job       jobState
	listeners map[chan []byte]bool
	lastEmit  time.Time
	lastSave  time.Time

	saves chan []any // import_jobs updates, written in order by one goroutine
}

func newJobs(s *Server) *Jobs {
	j := &Jobs{s: s, listeners: map[chan []byte]bool{}, saves: make(chan []any, 256)}
	j.job = jobState{stepIndex: -1, steps: []stepState{}, log: []string{}}
	return j
}

// begin runs once at server start.
func (j *Jobs) begin() {
	go j.writeSaves()
	go func() {
		// the server stopped while an import ran (closed window, restart): it can be resumed
		pool, err := j.s.db.get(context.Background())
		if err == nil {
			_, err = execSQL(context.Background(), pool, `UPDATE import_jobs SET status = 'paused',
				error = 'The web server stopped during the import', updated_at = now() WHERE status = 'running'`)
		}
		if err != nil {
			log.Println("database:", errText(err))
		}
	}()
}

// ---- status for the browser ----

func (j *Jobs) emitLocked(event string, v any) {
	data, err := toJSON(v)
	if err != nil {
		log.Println("job event:", err)
		return
	}
	msg := fmt.Appendf(nil, "event: %s\ndata: %s\n\n", event, data)
	for ch := range j.listeners {
		select {
		case ch <- msg:
		default: // this browser does not keep up: close its stream, it connects again by itself
			delete(j.listeners, ch)
			close(ch)
		}
	}
}

func (j *Jobs) percentLocked() int {
	n := len(j.job.steps)
	if n == 0 {
		return 0
	}
	if !j.job.running && j.job.exitCode == 0 {
		return 100
	}
	part := 0.0
	if j.job.total > 0 {
		part = math.Min(1, j.job.done/j.job.total)
	}
	for _, s := range j.job.steps {
		if s.State == "done" {
			part++
		}
	}
	return int(math.Round(part / float64(n) * 100))
}

func (j *Jobs) activeLocked() float64 {
	if j.job.activeSince.IsZero() {
		return j.job.activeSeconds
	}
	return j.job.activeSeconds + time.Since(j.job.activeSince).Seconds()
}

// speedLocked: photos/s and MB/s over the last few seconds of this step, and the time it still needs.
func (j *Jobs) speedLocked() (photos, mb, eta any) {
	s := j.job.samples
	if len(s) < 2 {
		return
	}
	a, b := s[0], s[len(s)-1]
	secs := b.at.Sub(a.at).Seconds()
	if secs < 2 {
		return // too early to tell
	}
	perSec := (b.done - a.done) / secs
	photos = perSec
	if v := (b.bytes - a.bytes) / secs / 1e6; v > 0 {
		mb = v
	}
	if perSec > 0 && j.job.total > 0 {
		eta = math.Max(0, (j.job.total-j.job.done)/perSec)
	}
	return
}

func (j *Jobs) statusLocked() J {
	b := &j.job
	photos, mb, eta := j.speedLocked()
	var importID, prescan, startedAt, kind, title any
	if b.importID != 0 {
		importID = b.importID
	}
	if b.prescan != nil {
		prescan = b.prescan
	}
	if b.kind != "" {
		kind, title, startedAt = b.kind, b.title, b.startedAt
	}
	return J{
		"running": b.running, "kind": kind, "title": title, "step": b.step,
		"clientId": b.clientID, "clientName": b.clientName, "steps": slices.Clone(b.steps), "stepIndex": b.stepIndex,
		"done": b.done, "total": b.total, "photoCount": b.photoCount, "percent": j.percentLocked(),
		"result": b.result, "error": b.err, "startedAt": startedAt, "endedAt": b.endedAt, "exitCode": b.exitCode,
		"importId": importID, "status": b.status, "folder": b.folder, "prescan": prescan,
		"bytesDone": b.bytesDone, "bytesTotal": b.prescan["bytes_total"], "currentFile": b.currentFile,
		"errors": b.errors + b.stepErrors, "activeSeconds": j.activeLocked(), "summary": b.summary,
		"photosPerSec": photos, "mbPerSec": mb, "etaSeconds": eta,
	}
}

func (j *Jobs) status() J {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.statusLocked()
}

func (j *Jobs) emitStatusLocked(force bool) {
	if !force && time.Since(j.lastEmit) < 500*time.Millisecond {
		return // at most 2 updates a second
	}
	j.lastEmit = time.Now()
	j.emitLocked("status", j.statusLocked())
	j.saveImportLocked(force)
}

func (j *Jobs) logLocked(line string) {
	j.job.log = append(j.job.log, line)
	if n := len(j.job.log) - maxLog; n > 0 {
		j.job.log = slices.Clone(j.job.log[n:])
	}
	j.emitLocked("log", line)
}

// busy returns an error while a job runs that works on this client (or on every client).
func (j *Jobs) busy(client *int) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.job.running && (j.job.clientID == nil || same(j.job.clientID, client)) {
		return fail(409, `Wait for "%s" to finish first`, j.job.title)
	}
	return nil
}

func (j *Jobs) running() error {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.runningLocked()
}

func (j *Jobs) runningLocked() error {
	if j.job.running {
		return fail(409, `"%s" is still running`, j.job.title)
	}
	return nil
}

// ---- import_jobs table ----

func (j *Jobs) saveImportLocked(force bool) {
	b := &j.job
	if b.importID == 0 || (!force && time.Since(j.lastSave) < time.Second) {
		return // about once a second is plenty
	}
	j.lastSave = time.Now()
	var summary any
	if b.summary != nil {
		if data, err := toJSON(b.summary); err == nil {
			summary = string(data)
		}
	}
	args := []any{b.importID, b.clientID, b.status, max(0, b.stepIndex), int(b.done), int(b.total), int(b.bytesDone),
		b.errors + b.stepErrors, b.currentFile, j.activeLocked(), summary, b.err,
		whole(b.prescan["files_total"]), whole(b.prescan["photos_total"]), whole(b.prescan["companions_total"]), whole(b.prescan["bytes_total"])}
	select {
	case j.saves <- args:
	default:
		log.Println("could not save import job: the database does not answer")
	}
}

func (j *Jobs) writeSaves() {
	for args := range j.saves {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		_, err := execSQL(ctx, j.s.db.pool, `
			UPDATE import_jobs SET client_id = (SELECT id FROM clients WHERE id = $2), status = $3, step_index = $4, done = $5, total = $6,
			  bytes_done = $7, errors = $8, current_file = $9, active_seconds = $10, summary = $11, error = $12,
			  files_total = $13, photos_total = $14, companions_total = $15, bytes_total = $16,
			  updated_at = now(), ended_at = CASE WHEN $3 IN ('done', 'failed', 'cancelled') THEN now() ELSE NULL END
			WHERE id = $1`, args...)
		cancel()
		if err != nil {
			log.Println("could not save import job:", errText(err))
		}
	}
}

// whole: a number as an int for the database, nil when it is not a number.
func whole(v any) any {
	if f, is := number(v); is {
		return int(f)
	}
	return nil
}

// ---- running the scripts ----

var (
	reProgress = regexp.MustCompile(`^PROGRESS\t(.+)$`)
	rePhotos   = regexp.MustCompile(`^PHOTOS\t(.+)$`)
	rePrescan  = regexp.MustCompile(`^PRESCAN\t(.+)$`)
	reFolder   = regexp.MustCompile(`^FOLDER\t(.+)\t(\d+)$`)
	reAlbum    = regexp.MustCompile(`^ALBUM\t(\d+)\t(\d+)\t(.+)$`)
	reFound    = regexp.MustCompile(`^Found (\d+) photo files`)
	reClient   = regexp.MustCompile(`^Client id=(\d+)$|\(id=(\d+)\) scanned`)
	reCount    = regexp.MustCompile(`\b(\d+)/(\d+)\b`)
)

// readLineLocked reads progress and results from what a script prints; false = keep it out of the log.
func (j *Jobs) readLineLocked(line string) bool {
	b := &j.job
	if m := reProgress.FindStringSubmatch(line); m != nil {
		var p struct {
			Done, Total, Bytes float64
			File               any
			Errors             int
		}
		if json.Unmarshal([]byte(m[1]), &p) != nil {
			return false
		}
		b.structured = true
		b.done, b.total, b.currentFile, b.stepErrors = p.Done, p.Total, p.File, p.Errors
		if b.step == "analyze" {
			b.bytesDone = p.Bytes // the step that reads the originals
		}
		now := time.Now()
		b.samples = append(b.samples, sample{now, p.Done, p.Bytes})
		for len(b.samples) > 2 && now.Sub(b.samples[1].at) > speedWindow {
			b.samples = b.samples[1:]
		}
		j.emitStatusLocked(false)
		return false
	}
	if m := rePhotos.FindStringSubmatch(line); m != nil {
		if json.Valid([]byte(m[1])) {
			j.emitLocked("photos", J{"importId": b.importID, "photos": json.RawMessage(m[1])})
		}
		return false
	}
	if m := rePrescan.FindStringSubmatch(line); m != nil {
		var p J
		if json.Unmarshal([]byte(m[1]), &p) == nil {
			b.prescan = p
			b.photoCount, _ = number(p["photos_total"])
		}
		j.emitStatusLocked(true)
		return true
	}
	if m := reFolder.FindStringSubmatch(line); m != nil {
		var folders []J
		if r, is := b.result.(J); is {
			folders, _ = r["folders"].([]J)
		}
		// a new list every time: an answer being sent may still hold the old one
		b.result = J{"folders": append(slices.Clone(folders), J{"name": strings.ReplaceAll(m[1], "/", `\`), "files": atoi(m[2])})}
		j.emitStatusLocked(true)
		return true
	}
	if m := reAlbum.FindStringSubmatch(line); m != nil {
		b.result = J{"album": atoi(m[1]), "files": atoi(m[2]), "folder": m[3]}
		j.emitStatusLocked(true)
		return false
	}
	if m := reFound.FindStringSubmatch(line); m != nil && b.photoCount == 0 {
		b.photoCount = float64(atoi(m[1]))
	}
	if m := reClient.FindStringSubmatch(line); m != nil {
		id := atoi(m[1] + m[2]) // only one of the two is filled
		b.clientID = &id
	}
	if !b.structured { // steps without PROGRESS lines: "done 40/1359"
		if m := reCount.FindStringSubmatch(line); m != nil {
			b.done, b.total = float64(atoi(m[1])), float64(atoi(m[2]))
			j.emitStatusLocked(false)
		}
	}
	return true
}

func atoi(s string) int { n, _ := strconv.Atoi(s); return n }

// lineWriter gives the output of a script to fn line by line.
type lineWriter struct {
	buf []byte
	fn  func(line string)
}

func (w *lineWriter) Write(p []byte) (int, error) {
	w.buf = append(w.buf, p...)
	for {
		i := bytes.IndexByte(w.buf, '\n')
		if i < 0 {
			return len(p), nil
		}
		w.fn(strings.TrimSuffix(string(w.buf[:i]), "\r"))
		w.buf = w.buf[i+1:]
	}
}

// runPython runs one script of the job and returns its exit code (-1: killed or not started).
func (j *Jobs) runPython(args []string) int {
	out := &lineWriter{fn: func(line string) {
		j.mu.Lock()
		defer j.mu.Unlock()
		if j.readLineLocked(line) {
			j.logLocked(line)
		}
	}}
	// no shell: arguments are passed as-is, so a folder name can't inject commands
	cmd := j.s.python(context.Background(), j.s.cfg.AIDir, args, "PYTHONUNBUFFERED=1", "PHOTO_SORTER_PROGRESS=1")
	cmd.Stdout, cmd.Stderr = out, out

	j.mu.Lock()
	j.logLocked("$ python " + strings.Join(args, " "))
	if j.job.pausing || j.job.cancelling || j.job.stopped { // asked for between two steps
		j.mu.Unlock()
		return -1
	}
	if err := start(cmd); err != nil {
		j.logLocked(fmt.Sprintf("Could not start Python (%s): %v", j.s.cfg.Python, err))
		j.mu.Unlock()
		return -1
	}
	j.job.proc = cmd.Process
	j.mu.Unlock()

	err := cmd.Wait()
	if len(out.buf) > 0 {
		out.fn(strings.TrimSuffix(string(out.buf), "\r"))
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	j.job.proc = nil
	if cmd.ProcessState == nil {
		j.logLocked(err.Error())
		return -1
	}
	return cmd.ProcessState.ExitCode()
}

func (j *Jobs) killLocked(why string) {
	if j.job.proc != nil {
		if err := j.job.proc.Kill(); err != nil {
			log.Println("could not stop the script:", err)
		}
	}
	j.logLocked(why)
}

// start runs tasks one after another in the background.
func (j *Jobs) start(meta jobMeta, tasks []task) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	if err := j.runningLocked(); err != nil {
		return err
	}
	if meta.startedAt == "" {
		meta.startedAt = isoTime(time.Now())
	}
	states := make([]stepState, len(tasks))
	for i, t := range tasks {
		states[i] = stepState{t.id, t.label, "waiting"}
		if i < meta.startIndex {
			states[i].State = "done"
		}
	}
	states[meta.startIndex].State = "running"
	photos, _ := number(meta.prescan["photos_total"])
	j.job = jobState{
		jobMeta: meta, running: true, step: tasks[meta.startIndex].id, steps: states, stepIndex: meta.startIndex,
		photoCount: photos, log: []string{}, status: "running", activeSince: time.Now(),
	}
	j.emitStatusLocked(true)
	go j.run(tasks, meta.startIndex)
	return nil
}

func (j *Jobs) run(tasks []task, startIndex int) {
	code := 0
	for i := startIndex; i < len(tasks) && code == 0; i++ {
		t := tasks[i]
		j.mu.Lock()
		b := &j.job
		b.errors += b.stepErrors
		b.stepIndex, b.step, b.done, b.total, b.stepErrors = i, t.id, 0, 0, 0
		b.samples, b.structured, b.currentFile = nil, false, nil
		b.steps[i].State = "running"
		j.emitStatusLocked(true)
		client := b.clientID
		j.mu.Unlock()

		if t.id == "organize" {
			j.s.moveMu.Lock() // see Server.moveMu
		}
		code = j.runPython(t.args(client))
		if t.id == "organize" {
			j.s.moveMu.Unlock()
		}

		j.mu.Lock()
		if b.pausing || b.cancelling {
			b.steps[i].State = "waiting"
			j.mu.Unlock()
			break
		}
		if code == 0 && t.check != nil {
			if problem := t.check(b.clientID); problem != "" {
				b.err, code = problem, -1
			}
		}
		if code != 0 {
			b.steps[i].State = "failed"
		} else {
			b.steps[i].State = "done"
			if total, is := number(b.prescan["bytes_total"]); is && t.id == "analyze" {
				b.bytesDone = total
			}
		}
		j.mu.Unlock()
	}
	j.finish(code)
}

func (j *Jobs) finish(code int) {
	j.mu.Lock()
	b := &j.job
	b.errors += b.stepErrors
	b.stepErrors = 0
	b.activeSeconds = j.activeLocked()
	b.activeSince = time.Time{}
	makeSummary := code == 0 && b.kind == "import" && !b.pausing && !b.cancelling
	client, errs, secs, bytesTotal := b.clientID, b.errors, b.activeSeconds, b.prescan["bytes_total"]
	j.mu.Unlock()

	var summary any
	if makeSummary {
		s, err := j.importSummary(client)
		if err != nil {
			log.Println("import summary:", errText(err))
		} else {
			s["errors"], s["seconds"], s["bytes"] = errs, int(math.Round(secs)), bytesTotal
			summary = s
		}
	}

	j.mu.Lock()
	defer j.mu.Unlock()
	b.running, b.currentFile = false, nil
	if b.pausing {
		b.status, b.exitCode, b.samples = "paused", nil, nil
		j.logLocked("⏸ paused")
	} else if b.cancelling {
		b.status, b.endedAt, b.exitCode, b.err = "cancelled", isoTime(time.Now()), -1, "Cancelled"
		j.logLocked("✖ cancelled")
	} else {
		b.summary, b.endedAt, b.exitCode = summary, isoTime(time.Now()), code
		if code == 0 {
			b.status = "done"
			j.logLocked("✔ finished")
		} else {
			b.status = "failed"
			if b.stopped {
				b.err = "Stopped"
			} else if b.err == nil {
				b.err = fmt.Sprintf(`"%s" failed (exit code %d). The log in Settings shows why.`, b.steps[b.stepIndex].Label, code)
			}
			j.logLocked(fmt.Sprintf("✖ %v", b.err))
		}
	}
	j.emitStatusLocked(true)
}

// importSummary: what an import did, shown at its end.
func (j *Jobs) importSummary(client *int) (J, error) {
	ctx := context.Background()
	pool, err := j.s.db.get(ctx)
	if err != nil {
		return nil, err
	}
	return one(ctx, pool, `SELECT
		(SELECT count(*) FROM photos WHERE client_id = $1)::int AS photos,
		(SELECT count(*) FROM photo_companions c JOIN photos p ON p.id = c.photo_id WHERE p.client_id = $1)::int AS companions,
		(SELECT count(*) FROM faces f JOIN photos p ON p.id = f.photo_id WHERE p.client_id = $1)::int AS faces,
		(SELECT count(DISTINCT d.group_id) FROM duplicates d JOIN photos p ON p.id = d.photo_id WHERE p.client_id = $1)::int AS "duplicateGroups",
		(SELECT count(*) FROM duplicates d JOIN photos p ON p.id = d.photo_id WHERE p.client_id = $1)::int AS "duplicatePhotos"`, client)
}

// ---- imports ----

// importTasks: the steps of an import of folder (client id known after the scan step).
func importTasks(folder, clientName string) []task {
	tasks := []task{{id: "prescan", label: "Counting the files", args: fixedArgs("prescan.py", folder)}}
	for _, id := range importSteps {
		s, _ := findStep(id)
		t := task{id: id, label: s.Title, args: func(client *int) []string {
			return []string{s.Script, "--client", strconv.Itoa(*client)}
		}}
		if id == "backup" {
			t.args = fixedArgs(s.Script)
		}
		if id == "scan" {
			// on Resume the client exists already: add the photos to it instead of a new client
			t.args = func(client *int) []string {
				args := []string{s.Script, folder, clientName}
				if client != nil {
					args = append(args, "--client-id", strconv.Itoa(*client))
				}
				return args
			}
			t.check = func(client *int) string {
				if client == nil {
					return "Could not read the new client id from scan_exif.py"
				}
				return ""
			}
		}
		tasks = append(tasks, t)
	}
	return tasks
}

// startImport, one click: register the folder as a client and run every step for it (client
// folder included).
func (j *Jobs) startImport(ctx context.Context, folder, name string) error {
	folder, name = strings.TrimSpace(folder), strings.TrimSpace(name)
	if len(folder) > 1 && strings.HasPrefix(folder, `"`) && strings.HasSuffix(folder, `"`) {
		folder = folder[1 : len(folder)-1]
	}
	if folder == "" {
		return fail(400, "Pick the photo folder")
	}
	folder, err := filepath.Abs(folder)
	if err != nil || !isDir(folder) {
		return fail(400, "Folder not found on this computer")
	}
	if name == "" {
		name = filepath.Base(folder)
	}
	if err := j.running(); err != nil {
		return err
	}
	pool, err := j.s.db.get(ctx)
	if err != nil {
		return err
	}
	paused, err := one(ctx, pool, "SELECT client_name FROM import_jobs WHERE status = 'paused' LIMIT 1")
	if err != nil {
		return err
	}
	if paused != nil {
		return fail(409, `The import of "%s" is paused. Resume or cancel it first.`, strOf(paused, "client_name"))
	}

	// photos.path comes from exiftool, which writes C:/a/b.jpg on Windows: compare with / everywhere
	prefix, pathSQL := strings.TrimSuffix(filepath.ToSlash(folder), "/")+"/", "p.path"
	if runtime.GOOS == "windows" {
		prefix, pathSQL = strings.ToLower(prefix), `lower(replace(p.path, '\', '/'))`
	}
	owner, err := one(ctx, pool, `SELECT c.name FROM photos p JOIN clients c ON c.id = p.client_id
		WHERE starts_with(`+pathSQL+`, $1) LIMIT 1`, prefix)
	if err != nil {
		return err
	}
	if owner != nil {
		return fail(409, `Photos in this folder were already imported as "%s". Delete that client first to import them again.`, strOf(owner, "name"))
	}

	tasks := importTasks(folder, name)
	ids := []string{}
	for _, t := range tasks {
		ids = append(ids, t.id)
	}
	row, err := one(ctx, pool, "INSERT INTO import_jobs (client_name, folder, steps) VALUES ($1, $2, $3) RETURNING id", name, folder, ids)
	if err != nil {
		return err
	}
	return j.start(jobMeta{kind: "import", title: "Importing " + name, clientName: name, folder: folder, importID: intOf(row, "id")}, tasks)
}

func rowPrescan(r J) J {
	if r["files_total"] == nil {
		return nil
	}
	return J{"files_total": r["files_total"], "photos_total": r["photos_total"], "companions_total": r["companions_total"], "bytes_total": r["bytes_total"]}
}

// rowStatus: an import_jobs row in the same shape as status() (for imports not running right now).
func rowStatus(r J) J {
	ids, _ := r["steps"].([]string)
	index, finished := intOf(r, "step_index"), r["status"] == "done"
	states := []stepState{}
	for i, id := range ids {
		st := stepState{id, "Counting the files", "waiting"}
		if s, found := findStep(id); found {
			st.Label = s.Title
		}
		if finished || i < index {
			st.State = "done"
		}
		states = append(states, st)
	}
	percent, exitCode := 100, any(0)
	if !finished {
		percent, exitCode = 0, nil
		if len(ids) > 0 {
			percent = int(math.Round(float64(index) / float64(len(ids)) * 100))
		}
	}
	var prescan any
	if p := rowPrescan(r); p != nil {
		prescan = p
	}
	return J{
		"running": false, "kind": "import", "title": "Importing " + strOf(r, "client_name"), "clientId": r["client_id"], "clientName": r["client_name"],
		"importId": r["id"], "status": r["status"], "folder": r["folder"], "stepIndex": index, "done": r["done"], "total": r["total"],
		"steps": states, "prescan": prescan, "bytesDone": r["bytes_done"], "bytesTotal": r["bytes_total"], "errors": r["errors"],
		"activeSeconds": r["active_seconds"], "summary": r["summary"], "error": r["error"], "percent": percent,
		"startedAt": r["started_at"], "endedAt": r["ended_at"], "exitCode": exitCode,
	}
}
