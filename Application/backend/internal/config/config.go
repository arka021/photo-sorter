// Package config holds every folder and setting of the web server, in one place (the Python
// scripts have the same list in ai/paths.py).
//
//	photo-sorter/
//	  Application/   code only: backend/, frontend/, ai/, guest_app/, database/, .env
//	  Clients/       photos only: one folder per client (events, People, Backup)
//	  Data/          made by the app: previews, work copies, models, database backups, ...
//
// Clients/ and Data/ are never in Git. PHOTO_SORTER_DATA / PHOTO_SORTER_CLIENTS in .env can move them.
package config

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/joho/godotenv"
)

type Config struct {
	Root, AppDir, AIDir, GuestAppDir string
	SchemaFile, FolderRules          string
	Dist                             string // React build (npm run build in frontend/)

	DataDir, ClientsDir          string
	PreviewDir, AlbumsDir, QRDir string

	Python    string // runs the pipeline steps
	Host      string // 127.0.0.1 on purpose: this app can run scripts and open files
	// WEB_PASSWORD: with WEB_HOST=0.0.0.0, other devices (a phone) must log in with it; without it
	// they are refused. This PC never needs it.
	WebPassword string
	Port      int
	GuestPort int
	GuestHost string // GUEST_HOST: 0.0.0.0 lets phones on the same Wi-Fi reach the guest app
	// GUEST_PUBLIC_URL: the fixed https address of a permanent Cloudflare tunnel to the guest app
	// (tunnel/cloudflared-config.example.yml). QR codes use it first. Only https addresses count.
	GuestPublicURL string

	// MEMORY_SAVER (auto, on, off; auto = on with 6 GB of RAM or less, like ai/low_memory.py): the
	// face search worker (about 0.5 GB) starts at the first search, not with the server, and stops
	// after FaceIdle (FACE_IDLE_MINUTES, default 10) without a search.
	MemorySaver bool
	FaceIdle    time.Duration

	DBHost, DBName, DBUser, DBPassword string
	DBPort                             int
}

// memorySaver: "on" / "off", or "auto": on when the PC has at most 6 GB of RAM.
func memorySaver(setting string) bool {
	switch strings.ToLower(strings.TrimSpace(setting)) {
	case "on", "1", "true", "yes":
		return true
	case "off", "0", "false", "no":
		return false
	}
	ram := totalRAMGB()
	return ram > 0 && ram <= 6
}

func env(name, fallback string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	return fallback
}

func envInt(name string, fallback int) (int, error) {
	n, err := strconv.Atoi(env(name, strconv.Itoa(fallback)))
	if err != nil {
		return 0, fmt.Errorf("%s in .env must be a number", name)
	}
	return n, nil
}

// findAppDir looks for Application/ from the program's own folder and from the current folder
// upwards, so both "go run ." and the built .exe work from anywhere.
func findAppDir() (string, error) {
	if dir := os.Getenv("PHOTO_SORTER_APP"); dir != "" {
		return filepath.Abs(dir)
	}
	var starts []string
	if exe, err := os.Executable(); err == nil {
		starts = append(starts, filepath.Dir(exe))
	}
	if wd, err := os.Getwd(); err == nil {
		starts = append(starts, wd)
	}
	for _, dir := range starts {
		for {
			for _, app := range []string{dir, filepath.Join(dir, "Application")} {
				if _, err := os.Stat(filepath.Join(app, "database", "schema.sql")); err == nil {
					return app, nil
				}
			}
			parent := filepath.Dir(dir)
			if parent == dir {
				break
			}
			dir = parent
		}
	}
	return "", errors.New("could not find the Application folder: start the server from Application/backend")
}

func Load() (*Config, error) {
	app, err := findAppDir()
	if err != nil {
		return nil, err
	}
	// variables that are already set win over .env
	if err := godotenv.Load(filepath.Join(app, ".env")); err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("could not read .env: %w", err)
	}
	c := &Config{AppDir: app, Root: filepath.Dir(app)}
	c.AIDir = filepath.Join(app, "ai")
	c.GuestAppDir = filepath.Join(app, "guest_app")
	c.SchemaFile = filepath.Join(app, "database", "schema.sql")
	c.FolderRules = filepath.Join(c.AIDir, "folder_rules.json")
	c.Dist = filepath.Join(app, "frontend", "dist")

	if c.DataDir, err = filepath.Abs(env("PHOTO_SORTER_DATA", filepath.Join(c.Root, "Data"))); err != nil {
		return nil, err
	}
	if c.ClientsDir, err = filepath.Abs(env("PHOTO_SORTER_CLIENTS", filepath.Join(c.Root, "Clients"))); err != nil {
		return nil, err
	}
	c.PreviewDir = filepath.Join(c.DataDir, "previews")
	c.AlbumsDir = filepath.Join(c.DataDir, "albums") // written by ai/export_album.py
	c.QRDir = filepath.Join(c.DataDir, "guest", "qr")

	venv := filepath.Join(c.AIDir, "venv", "bin", "python")
	if runtime.GOOS == "windows" {
		venv = filepath.Join(c.AIDir, "venv", "Scripts", "python.exe")
	}
	if _, err := os.Stat(venv); err != nil {
		venv = "python"
	}
	c.Python = env("PYTHON", venv)
	c.Host = env("WEB_HOST", "127.0.0.1")
	c.WebPassword = os.Getenv("WEB_PASSWORD")
	if u := strings.TrimRight(strings.TrimSpace(os.Getenv("GUEST_PUBLIC_URL")), "/"); strings.HasPrefix(u, "https://") && !strings.ContainsAny(u, " \"'<>") {
		c.GuestPublicURL = u
	}
	c.GuestHost = env("GUEST_HOST", "127.0.0.1")
	c.MemorySaver = memorySaver(env("MEMORY_SAVER", "auto"))
	idle, err := envInt("FACE_IDLE_MINUTES", 10)
	if err != nil {
		return nil, err
	}
	c.FaceIdle = time.Duration(max(1, idle)) * time.Minute
	c.DBHost = env("POSTGRES_HOST", "localhost")
	c.DBName = env("POSTGRES_DB", "photo_sorter")
	c.DBUser = env("POSTGRES_USER", "photo")
	c.DBPassword = env("POSTGRES_PASSWORD", "change_me")
	if c.Port, err = envInt("WEB_PORT", 3000); err != nil {
		return nil, err
	}
	if c.GuestPort, err = envInt("GUEST_PORT", 8000); err != nil {
		return nil, err
	}
	if c.DBPort, err = envInt("POSTGRES_PORT", 5432); err != nil {
		return nil, err
	}
	return c, nil
}
