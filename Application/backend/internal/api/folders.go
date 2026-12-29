package api

// Clients/<Client>/: each client's own folder, built by ai/client_folders.py (event folders,
// People/ hard links, Backup/Similar|Duplicate|Blur). Helpers to find it, to name files without
// overwriting, and to bring it up to date after a change. The source files (photos.path) are never
// moved or changed: only files inside Clients/ move.
// Also: the event folder names ai/folder_rules.json can give, and checking a typed name.

import (
	"bytes"
	"cmp"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

func (s *Server) clientDir(folder string) string {
	if folder == "" {
		return ""
	}
	return filepath.Join(s.cfg.ClientsDir, folder)
}

func (s *Server) backupDir(folder string, k backupKind) string {
	return filepath.Join(s.cfg.ClientsDir, folder, "Backup", k.sub)
}

// freeName: a free file name in dir: "ARP0001.JPG", else "ARP0001 (2).JPG", ... (taken: names given out already)
func freeName(dir, name string, taken map[string]bool) string {
	ext := filepath.Ext(name)
	stem := strings.TrimSuffix(name, ext)
	for n := 1; ; n++ {
		file := filepath.Join(dir, name)
		if n > 1 {
			file = filepath.Join(dir, fmt.Sprintf("%s (%d)%s", stem, n, ext))
		}
		key := strings.ToLower(file)
		// Lstat, and only "not there" counts as free: never risk writing over a file
		if _, err := os.Lstat(file); os.IsNotExist(err) && !taken[key] {
			taken[key] = true
			return file
		}
	}
}

var driveStart = regexp.MustCompile(`^[A-Za-z]:`)

// fileProblem: why a photo's file in its client folder cannot be moved ("" when it can).
func fileProblem(photo J) string {
	if exists(strOf(photo, "client_file")) {
		return ""
	}
	src := strOf(photo, "path")
	if exists(src) {
		return `not in the client folder yet: click "Update client folder" on the client page`
	}
	if drive := strings.ToUpper(driveStart.FindString(src)); drive != "" && !exists(drive+`\`) {
		return "drive " + drive + " is not connected, and the photo is not in the client folder yet"
	}
	if dir := filepath.Dir(src); !exists(dir) {
		return "folder " + dir + " does not exist, and the photo is not in the client folder yet"
	}
	return "file not found"
}

// folderSync runs ai/client_folders.py --client <id> in the background, one client at a time
// (the page does not wait); errors are only logged.
type folderSync struct {
	s       *Server
	mu      sync.Mutex
	waiting []int
	active  bool
}

func (f *folderSync) add(client *int) {
	if client == nil {
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if !slices.Contains(f.waiting, *client) { // once is enough: the script looks at the whole client
		f.waiting = append(f.waiting, *client)
	}
	if !f.active {
		f.active = true
		go f.work()
	}
}

func (f *folderSync) work() {
	for {
		f.mu.Lock()
		if len(f.waiting) == 0 {
			f.active = false
			f.mu.Unlock()
			return
		}
		id := f.waiting[0]
		f.waiting = f.waiting[1:]
		f.mu.Unlock()
		f.s.moveMu.Lock()
		_, err := f.s.runScript(f.s.cfg.AIDir, 30*time.Minute, "client_folders.py", "--client", strconv.Itoa(id))
		f.s.moveMu.Unlock()
		if err != nil {
			log.Printf("client folder of client %d: %v", id, err)
		}
	}
}

// listClientFolder: the folders inside a client folder, for the Client folders page: events,
// then People/<name>, then Backup/<kind>.
func listClientFolder(dir string) ([]J, error) {
	type folder struct {
		rank  int
		name  string
		files int
	}
	all := []folder{}
	add := func(rank int, name, full string) error {
		entries, err := os.ReadDir(full)
		if err != nil {
			return err
		}
		n := 0
		for _, e := range entries {
			if e.Type().IsRegular() {
				n++
			}
		}
		all = append(all, folder{rank, name, n})
		return nil
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		full := filepath.Join(dir, e.Name())
		rank := map[string]int{"People": 1, "Backup": 2}[e.Name()]
		if rank == 0 {
			if err := add(0, e.Name(), full); err != nil {
				return nil, err
			}
			continue
		}
		subs, err := os.ReadDir(full)
		if err != nil {
			return nil, err
		}
		for _, sub := range subs {
			if sub.IsDir() {
				if err := add(rank, e.Name()+`\`+sub.Name(), filepath.Join(full, sub.Name())); err != nil {
					return nil, err
				}
			}
		}
	}
	slices.SortFunc(all, func(a, b folder) int {
		return cmp.Or(cmp.Compare(a.rank, b.rank), strings.Compare(strings.ToLower(a.name), strings.ToLower(b.name)), strings.Compare(a.name, b.name))
	})
	out := []J{}
	for _, f := range all {
		out = append(out, J{"name": f.name, "files": f.files})
	}
	return out, nil
}

func (s *Server) getSorted(w http.ResponseWriter, r *http.Request) error {
	pool, err := s.db.get(r.Context())
	if err != nil {
		return err
	}
	clients, err := query(r.Context(), pool, "SELECT id, name, folder FROM clients ORDER BY id DESC")
	if err != nil {
		return err
	}
	for _, c := range clients {
		dir := s.clientDir(strOf(c, "folder")) // Clients/<Client>/
		c["path"], c["exported"], c["folders"] = strOrNil(dir), false, []J{}
		if !isDir(dir) {
			continue
		}
		st, err := os.Stat(dir)
		if err != nil {
			return err
		}
		if c["folders"], err = listClientFolder(dir); err != nil {
			return err
		}
		c["exported"], c["builtAt"] = true, isoTime(st.ModTime())
	}
	return ok(w, clients)
}

// ---- event folder names ----

type folderNames struct {
	file  string
	mu    sync.Mutex
	mtime time.Time
	names []string
}

// get: every folder name ai/folder_rules.json can give ("marriage/wedding", "birthday", ...,
// "unsorted"), read again when the file changes, so the lists match what classify_events.py makes.
func (f *folderNames) get() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	st, err := os.Stat(f.file)
	if err == nil && !st.ModTime().Equal(f.mtime) {
		var names []string
		if names, err = readFolderRules(f.file); err == nil {
			f.mtime, f.names = st.ModTime(), names
		}
	}
	if err != nil {
		log.Println("folder rules:", err) // just the client's own folders
	}
	return append([]string{}, f.names...)
}

func readFolderRules(file string) ([]string, error) {
	data, err := os.ReadFile(file)
	if err != nil {
		return nil, err
	}
	var rules struct {
		Categories       json.RawMessage
		Others, Unsorted, Review string
	}
	if err := json.Unmarshal(data, &rules); err != nil {
		return nil, err
	}
	names := []string{}
	mains, specs, err := orderedKeys(rules.Categories)
	if err != nil {
		return nil, err
	}
	for i, main := range mains {
		var spec struct{ Subs json.RawMessage }
		if err := json.Unmarshal(specs[i], &spec); err != nil {
			return nil, err
		}
		subs, _, err := orderedKeys(spec.Subs)
		if err != nil {
			return nil, err
		}
		if len(subs) == 0 {
			names = append(names, main)
			continue
		}
		for _, sub := range subs {
			names = append(names, main+"/"+sub)
		}
		names = append(names, main+"/"+cmp.Or(rules.Others, "others"))
	}
	// review: photos whose sub-folder was unclear (classify_events.py); unsorted stays last
	return append(names, cmp.Or(rules.Review, "review"), cmp.Or(rules.Unsorted, "unsorted")), nil
}

// orderedKeys: the keys of a JSON object in file order (a Go map has no order), without the
// ones starting with "_" (comments).
func orderedKeys(data json.RawMessage) (keys []string, values []json.RawMessage, err error) {
	if len(data) == 0 || string(data) == "null" {
		return nil, nil, nil
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	if t, err := dec.Token(); err != nil || t != json.Delim('{') {
		return nil, nil, fmt.Errorf("expected an object")
	}
	for dec.More() {
		t, err := dec.Token()
		if err != nil {
			return nil, nil, err
		}
		var v json.RawMessage
		if err := dec.Decode(&v); err != nil {
			return nil, nil, err
		}
		if key := t.(string); !strings.HasPrefix(key, "_") {
			keys, values = append(keys, key), append(values, v)
		}
	}
	return keys, values, nil
}

func (s *Server) getFolderNames(w http.ResponseWriter, _ *http.Request) error {
	return ok(w, s.names.get())
}

// cleanLabel checks a folder name: "wedding", or main/sub "marriage/wedding" (two levels at most).
func cleanLabel(v any) (string, error) {
	parts := strings.Split(strings.ToLower(text(v)), "/")
	for i, p := range parts {
		parts[i] = strings.Join(strings.Fields(p), " ")
	}
	if strings.Join(parts, "") == "" {
		return "", fail(400, "Folder name is required")
	}
	if len(parts) > 2 || slices.Contains(parts, "") {
		return "", fail(400, `Use "folder" or "main folder/sub-folder"`)
	}
	label := strings.Join(parts, "/")
	if parts[0] == "people" || strings.HasPrefix(parts[0], "review - ") || len([]rune(label)) > 60 {
		return "", fail(400, "Choose another folder name")
	}
	return label, nil
}
