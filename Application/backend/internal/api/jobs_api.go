package api

// Import, export, pipeline steps and their progress: request handlers.

import (
	"net/http"
	"path/filepath"
	"slices"
	"strconv"
	"time"
)

func (s *Server) postImport(w http.ResponseWriter, r *http.Request) error {
	body, err := readBody(w, r)
	if err != nil {
		return err
	}
	if err := s.jobs.startImport(r.Context(), text(body["folder"]), text(body["name"])); err != nil {
		return err
	}
	return ok(w, s.jobs.status())
}

// the import to show: the one running, else the newest (paused, finished, ...)
func (s *Server) getImportCurrent(w http.ResponseWriter, r *http.Request) error {
	if st := s.jobs.status(); st["kind"] == "import" && st["importId"] != nil && st["status"] != nil {
		return ok(w, st)
	}
	pool, err := s.db.get(r.Context())
	if err != nil {
		return err
	}
	row, err := one(r.Context(), pool, "SELECT * FROM import_jobs ORDER BY id DESC LIMIT 1")
	if err != nil {
		return err
	}
	if row == nil {
		return ok(w, nil)
	}
	return ok(w, rowStatus(row))
}

// the newest photos of an import whose preview is made (and those that failed), newest first
func (s *Server) getImportRecent(w http.ResponseWriter, r *http.Request) error {
	id, err := pathInt(r, "id")
	if err != nil {
		return err
	}
	limit, err := queryInt(r, "limit")
	if err != nil {
		return err
	}
	n := 60
	if limit != nil && *limit != 0 {
		n = min(max(*limit, 1), 500)
	}
	ctx := r.Context()
	pool, err := s.db.get(ctx)
	if err != nil {
		return err
	}
	ij, err := one(ctx, pool, "SELECT client_id FROM import_jobs WHERE id = $1", id)
	if err != nil {
		return err
	}
	if ij == nil {
		return fail(404, "Import not found")
	}
	client := intPtr(ij, "client_id")
	count, err := one(ctx, pool, "SELECT count(analyzed_at)::int AS n FROM photos WHERE client_id = $1", client)
	if err != nil {
		return err
	}
	rows, err := query(ctx, pool, `
		SELECT p.id, p.path, p.analyze_error,
		  (d.photo_id IS NOT NULL OR EXISTS (SELECT 1 FROM photos q
		     WHERE q.client_id = p.client_id AND q.sha256 = p.sha256 AND q.id < p.id)) AS duplicate
		FROM photos p LEFT JOIN duplicates d ON d.photo_id = p.id
		WHERE p.client_id = $1 AND p.analyzed_at IS NOT NULL
		ORDER BY p.analyzed_at DESC, p.id DESC LIMIT $2`, client, n)
	if err != nil {
		return err
	}
	photos := []J{}
	for _, p := range rows {
		photo := J{"id": p["id"], "name": baseName(strOf(p, "path")), "status": "done"}
		if e := strOf(p, "analyze_error"); e != "" {
			photo["status"], photo["error"] = "error", e
		} else if boolOf(p, "duplicate") {
			photo["status"] = "duplicate"
		}
		photos = append(photos, photo)
	}
	return ok(w, J{"total": count["n"], "photos": photos})
}

func (s *Server) postImportPause(w http.ResponseWriter, r *http.Request) error {
	id, err := pathInt(r, "id")
	if err != nil {
		return err
	}
	j := s.jobs
	j.mu.Lock()
	defer j.mu.Unlock()
	if !j.job.running || j.job.kind != "import" || j.job.importID != id {
		return fail(400, "This import is not running")
	}
	j.job.pausing = true
	j.killLocked("Pause requested") // the scripts save every 20 photos and skip finished photos on Resume
	return ok(w, J{"ok": true})
}

func (s *Server) postImportResume(w http.ResponseWriter, r *http.Request) error {
	id, err := pathInt(r, "id")
	if err != nil {
		return err
	}
	pool, err := s.db.get(r.Context())
	if err != nil {
		return err
	}
	row, err := one(r.Context(), pool, "SELECT * FROM import_jobs WHERE id = $1", id)
	if err != nil {
		return err
	}
	if row == nil {
		return fail(404, "Import not found")
	}
	if row["status"] != "paused" {
		return fail(400, "This import is %s, not paused", strOf(row, "status"))
	}
	if err := s.jobs.running(); err != nil {
		return err
	}
	folder, name := strOf(row, "folder"), strOf(row, "client_name")
	if !exists(folder) {
		return fail(400, "The folder is not there any more: %s", folder)
	}
	tasks := importTasks(folder, name)
	startIndex := min(intOf(row, "step_index"), len(tasks)-1)
	client := intPtr(row, "client_id")
	if client == nil {
		// no client yet: the scan step has to run (again)
		startIndex = min(startIndex, slices.IndexFunc(tasks, func(t task) bool { return t.id == "scan" }))
	}
	active, _ := number(row["active_seconds"])
	err = s.jobs.start(jobMeta{
		kind: "import", title: "Importing " + name, clientName: name, clientID: client,
		folder: folder, importID: id, startIndex: startIndex, prescan: rowPrescan(row),
		bytesDone: float64(intOf(row, "bytes_done")), errors: intOf(row, "errors"), activeSeconds: active, startedAt: strOf(row, "started_at"),
	}, tasks)
	if err != nil {
		return err
	}
	return ok(w, s.jobs.status())
}

func (s *Server) postImportCancel(w http.ResponseWriter, r *http.Request) error {
	id, err := pathInt(r, "id")
	if err != nil {
		return err
	}
	j := s.jobs
	j.mu.Lock()
	if j.job.running && j.job.kind == "import" && j.job.importID == id {
		defer j.mu.Unlock()
		j.job.cancelling = true
		j.killLocked("Cancel requested")
		return ok(w, J{"ok": true})
	}
	j.mu.Unlock()
	pool, err := s.db.get(r.Context())
	if err != nil {
		return err
	}
	n, err := execSQL(r.Context(), pool, `UPDATE import_jobs SET status = 'cancelled', error = 'Cancelled', ended_at = now(), updated_at = now()
		WHERE id = $1 AND status = 'paused'`, id)
	if err != nil {
		return err
	}
	if n == 0 {
		return fail(400, "This import is not running or paused")
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.job.importID == id && !j.job.running {
		j.job.status, j.job.err = "cancelled", "Cancelled"
	}
	j.emitStatusLocked(true)
	return ok(w, J{"ok": true})
}

func (s *Server) postClientExport(w http.ResponseWriter, r *http.Request) error {
	id, err := pathInt(r, "id")
	if err != nil {
		return err
	}
	pool, err := s.db.get(r.Context())
	if err != nil {
		return err
	}
	client, err := needClient(r.Context(), pool, id)
	if err != nil {
		return err
	}
	name := strOf(client, "name")
	err = s.jobs.start(jobMeta{kind: "export", title: "Updating the folder of " + name, clientID: &id, clientName: name},
		[]task{{id: "organize", label: "Building client folder", args: fixedArgs("client_folders.py", "--client", strconv.Itoa(id))}})
	if err != nil {
		return err
	}
	return ok(w, s.jobs.status())
}

func (s *Server) getPipelineSteps(w http.ResponseWriter, _ *http.Request) error {
	return ok(w, J{"steps": steps, "python": s.cfg.Python, "job": s.jobs.status()})
}

// Settings > Advanced: run one script for every client
func (s *Server) postPipelineRun(w http.ResponseWriter, r *http.Request) error {
	body, err := readBody(w, r)
	if err != nil {
		return err
	}
	st, found := findStep(text(body["step"]))
	if !found {
		return fail(400, "Unknown step")
	}
	args := []string{st.Script}
	if st.NeedsFolder {
		folder := trimmed(body["folder"])
		if folder == "" || !isDir(folder) {
			return fail(400, "Folder not found on this computer")
		}
		if folder, err = filepath.Abs(folder); err != nil {
			return err
		}
		args = append(args, folder)
		if client := trimmed(body["client"]); client != "" {
			args = append(args, client)
		}
	}
	if st.ID == "remove" && body["apply"] == true {
		// done here, the same way as the Duplicates tab: files go to each client's Backup/Duplicate/
		// with a snapshot, so Restore works (the script only shows the plan)
		if err := s.jobs.running(); err != nil {
			return err
		}
		moved, skipped, err := s.moveAllDuplicates(r.Context())
		if err != nil {
			return err
		}
		status := s.jobs.status()
		status["applied"] = J{"moved": moved, "skipped": skipped}
		return ok(w, status)
	}
	tasks := []task{{id: st.ID, label: st.Title, args: fixedArgs(args...)}}
	if slices.Contains(updatesFolders, st.ID) {
		org, _ := findStep("organize")
		tasks = append(tasks, task{id: org.ID, label: org.Title, args: fixedArgs(org.Script)})
	}
	err = s.jobs.start(jobMeta{kind: "step", title: st.Title}, tasks)
	if err != nil {
		return err
	}
	return ok(w, s.jobs.status())
}

// Settings: one click runs every step. With a folder it imports that folder (like Import folder);
// without one it redoes every step for every client.
func (s *Server) postPipelineRunAll(w http.ResponseWriter, r *http.Request) error {
	body, err := readBody(w, r)
	if err != nil {
		return err
	}
	if trimmed(body["folder"]) != "" {
		err = s.jobs.startImport(r.Context(), text(body["folder"]), text(body["client"]))
	} else {
		tasks := []task{}
		for _, id := range runAllSteps {
			st, _ := findStep(id)
			args := []string{st.Script}
			if id == "faces" {
				args = append(args, "--redo") // it skips photos already done otherwise
			}
			tasks = append(tasks, task{id: id, label: st.Title, args: fixedArgs(args...)})
		}
		err = s.jobs.start(jobMeta{kind: "step", title: "Running all steps for every client"}, tasks)
	}
	if err != nil {
		return err
	}
	return ok(w, s.jobs.status())
}

func (s *Server) postPipelineStop(w http.ResponseWriter, _ *http.Request) error {
	j := s.jobs
	j.mu.Lock()
	defer j.mu.Unlock()
	if !j.job.running {
		return fail(400, "Nothing is running")
	}
	j.job.stopped = true
	j.killLocked("Stop requested")
	return ok(w, J{"ok": true})
}

// progress and log as Server-Sent Events: "init" with everything so far, then status / log / photos
func (s *Server) getPipelineStream(w http.ResponseWriter, r *http.Request) {
	j := s.jobs
	ch := make(chan []byte, 1024)
	j.mu.Lock()
	first, err := toJSON(J{"job": j.statusLocked(), "log": j.job.log})
	if err == nil {
		j.listeners[ch] = true
	}
	j.mu.Unlock()
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	defer func() {
		j.mu.Lock()
		delete(j.listeners, ch)
		j.mu.Unlock()
	}()

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	out := http.NewResponseController(w)
	send := func(msg string) bool {
		_, err := w.Write([]byte(msg))
		return err == nil && out.Flush() == nil
	}
	if !send("event: init\ndata: " + string(first) + "\n\n") {
		return
	}
	ping := time.NewTicker(25 * time.Second)
	defer ping.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-ping.C:
			if !send(": ping\n\n") {
				return
			}
		case msg, open := <-ch:
			if !open || !send(string(msg)) {
				return
			}
		}
	}
}
