// Package api is the web server's JSON API: every address (below) and its handler.
package api

import (
	"context"
	"net/http"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"photo-sorter/backend/internal/config"
)

type Server struct {
	cfg   *config.Config
	db    *database
	jobs  *Jobs
	faces *faceSearch
	sync  *folderSync
	names *folderNames

	// Held while a photo moves to or from a backup, and while ai/client_folders.py runs: that script
	// would put a file it finds missing back into its event folder in the middle of a move.
	moveMu sync.Mutex
}

func New(cfg *config.Config) (*Server, error) {
	db, err := newDatabase(cfg)
	if err != nil {
		return nil, err
	}
	s := &Server{cfg: cfg, db: db, names: &folderNames{file: cfg.FolderRules}}
	s.jobs = newJobs(s)
	s.faces = &faceSearch{s: s, queries: map[string]savedQuery{}}
	s.sync = &folderSync{s: s}
	return s, nil
}

// Start begins the background work. The face models load now, so the first "Search by face" does
// not wait for them.
func (s *Server) Start() {
	s.jobs.begin()
	go s.faces.warmUp()
	go s.watchGuestNames()
	go s.backupDaily()
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	for pattern, fn := range map[string]handler{
		// overview
		"GET /api/health": s.getHealth,
		"GET /api/stats":  s.getStats,

		// clients, events, people
		"GET /api/clients":              s.getClients,
		"GET /api/clients/{id}":         s.getClient,
		"DELETE /api/clients/{id}":      s.deleteClient,
		"POST /api/clients/{id}/reveal": s.postClientReveal,
		"GET /api/events/{id}":          s.getEvent,
		"PATCH /api/events/{id}":        s.patchEvent,
		"GET /api/folder-names":         s.getFolderNames,
		"GET /api/people":               s.getPeople,
		"PUT /api/people/{cluster}":     s.putPerson,
		"GET /api/sorted":               s.getSorted,
		"POST /api/pick-folder":         s.postPickFolder,

		// photos
		"GET /api/photos":               s.getPhotos,
		"POST /api/photos/move":         s.postPhotosMove,
		"GET /api/photos/{id}":          s.getPhoto,
		"PATCH /api/photos/{id}":        s.patchPhoto,
		"GET /api/photos/{id}/preview":  s.getPhotoPreview,
		"GET /api/photos/{id}/work":     s.getPhotoWork,
		"GET /api/photos/{id}/original": s.getPhotoOriginal,
		"POST /api/photos/{id}/reveal":  s.postPhotoReveal,

		// duplicates, review, similar photos, backups
		"GET /api/duplicates":                   s.getDuplicates,
		"POST /api/duplicates/{group}/resolve":  s.postDuplicatesResolve,
		"GET /api/review":                       s.getReview,
		"POST /api/review/keep":                 s.postReviewKeep,
		"POST /api/review/move":                 s.postReviewMove,
		"GET /api/similar":                      s.getSimilar,
		"GET /api/similar/plan":                 s.getSimilarPlan,
		"POST /api/similar/best":                s.postSimilarBest,
		"POST /api/similar/accept":              s.postSimilarAccept,
		"POST /api/similar/backup":              s.postSimilarBackup,
		"GET /api/clients/{id}/backups":         s.getClientBackups,
		"POST /api/backups/{kind}/reveal":       s.postBackupReveal,
		"GET /api/backups/{kind}/{id}/preview":  s.getBackupPreview,
		"POST /api/backups/{kind}/{id}/restore": s.postBackupRestore,

		// best photos and albums
		"GET /api/clients/{id}/best-group":          s.getBestGroup,
		"POST /api/clients/{id}/best-group/collect": s.postBestGroupCollect,
		"POST /api/clients/{id}/best-group/photos":  s.postBestGroupPhotos,
		"GET /api/clients/{id}/albums":              s.getClientAlbums,
		"POST /api/clients/{id}/albums":             s.postClientAlbum,
		"GET /api/albums/{id}":                      s.getAlbum,
		"PUT /api/albums/{id}":                      s.putAlbum,
		"DELETE /api/albums/{id}":                   s.deleteAlbum,
		"POST /api/albums/{id}/export":              s.postAlbumExport,
		"POST /api/albums/{id}/reveal":              s.postAlbumReveal,

		// search by face, guests
		"POST /api/face-search/upload": s.postFaceSearchUpload,
		"POST /api/face-search":        s.postFaceSearch,
		"GET /api/guest/events":        s.getGuestEvents,
		"POST /api/guest/events":       s.postGuestEvent,
		"POST /api/guest/qr":           s.postGuestQR,

		// guests and who they are in the photos
		"GET /api/guests":                          s.getGuests,
		"GET /api/guests/pending":                  s.getGuestsPending,
		"GET /api/guests/{id}/face":                s.getGuestFace,
		"DELETE /api/guests/{id}":                  s.deleteGuest,
		"POST /api/guest-links/{id}/{action}":      s.postGuestLink,
		"POST /api/people/{cluster}/merge":         s.postPersonMerge,
		"POST /api/people/{cluster}/not-same":      s.postPersonNotSame,
		"GET /api/clients/{id}/people-suggestions": s.getPeopleSuggestions,

		// import, export, pipeline
		"POST /api/import":              s.postImport,
		"GET /api/import/current":       s.getImportCurrent,
		"GET /api/import/{id}/recent":   s.getImportRecent,
		"POST /api/import/{id}/pause":   s.postImportPause,
		"POST /api/import/{id}/resume":  s.postImportResume,
		"POST /api/import/{id}/cancel":  s.postImportCancel,
		"POST /api/clients/{id}/export": s.postClientExport,
		"GET /api/pipeline/steps":       s.getPipelineSteps,
		"POST /api/pipeline/run":        s.postPipelineRun,
		"POST /api/pipeline/run-all":    s.postPipelineRunAll,
		"POST /api/pipeline/stop":       s.postPipelineStop,
	} {
		mux.HandleFunc(pattern, wrap(fn))
	}
	mux.HandleFunc("GET /api/pipeline/stream", s.getPipelineStream)

	mux.HandleFunc("GET /api/guest/qr-files/", static(s.cfg.QRDir, "/api/guest/qr-files/"))

	mux.HandleFunc("/api/", wrap(func(http.ResponseWriter, *http.Request) error { return fail(404, "Unknown address") }))
	mux.HandleFunc("/", s.page)
	return newGuard(s.cfg.WebPassword).wrapHandler(mux)
}

// page serves the React build: a file when there is one, else index.html (React Router picks the page).
func (s *Server) page(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.NotFound(w, r)
		return
	}
	file := localPath(s.cfg.Dist, strings.TrimPrefix(r.URL.Path, "/"))
	if file == "" || !exists(file) || isDir(file) {
		if strings.HasPrefix(r.URL.Path, "/assets/") {
			http.NotFound(w, r)
			return
		}
		file = filepath.Join(s.cfg.Dist, "index.html")
	}
	if !exists(file) {
		http.Error(w, `React app not built yet. Run "npm run build" in Application/frontend.`, http.StatusServiceUnavailable)
		return
	}
	serveFile(w, r, file, "public, max-age=0")
}

// native "pick a folder" dialog (Windows). Elsewhere the folder path is typed in.
func (s *Server) postPickFolder(w http.ResponseWriter, _ *http.Request) error {
	if runtime.GOOS != "windows" {
		return fail(501, "Type the folder path instead")
	}
	script := strings.Join([]string{
		"[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false",
		"Add-Type -AssemblyName System.Windows.Forms",
		"$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true }",
		"$d = New-Object System.Windows.Forms.FolderBrowserDialog",
		"$d.Description = 'Pick the photo folder'",
		"if ($d.ShowDialog($owner) -eq 'OK') { [Console]::Out.Write($d.SelectedPath) }",
	}, "; ")
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-STA", "-Command", script)
	hideConsole(cmd)
	out, err := cmd.Output()
	if err != nil && len(out) == 0 {
		return fail(500, "Could not open the folder picker. Type the path instead.")
	}
	return ok(w, J{"folder": strOrNil(strings.TrimSpace(string(out)))})
}
