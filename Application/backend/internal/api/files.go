package api

// Files on disk: moving a file, opening Explorer, sending photo files, running programs.

import (
	"bytes"
	"context"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

func exists(file string) bool {
	if file == "" {
		return false
	}
	_, err := os.Stat(file)
	return err == nil
}

func isDir(dir string) bool {
	st, err := os.Stat(dir)
	return err == nil && st.IsDir()
}

func baseName(file string) string {
	if file == "" {
		return ""
	}
	return filepath.Base(file)
}

// removeFile deletes a file the app made; one that is already gone is fine.
func removeFile(file string) {
	if err := os.Remove(file); err != nil && !os.IsNotExist(err) {
		log.Println("could not delete:", err)
	}
}

// reveal opens a file or folder in Explorer (Finder / file manager elsewhere). Local app only.
func reveal(target string, selectIt bool) {
	target, err := filepath.Abs(target) // exiftool stores C:/a/b.jpg; Explorer needs C:\a\b.jpg
	if err == nil {
		var cmd *exec.Cmd
		switch {
		case runtime.GOOS == "windows":
			cmd = explorer(target, selectIt)
		case runtime.GOOS == "darwin" && selectIt:
			cmd = exec.Command("open", "-R", target)
		case runtime.GOOS == "darwin":
			cmd = exec.Command("open", target)
		case selectIt:
			cmd = exec.Command("xdg-open", filepath.Dir(target))
		default:
			cmd = exec.Command("xdg-open", target)
		}
		if err = cmd.Start(); err == nil {
			go func() { _ = cmd.Wait() }() // Explorer's exit code means nothing
		}
	}
	if err != nil {
		log.Println("could not open file manager:", err)
	}
}

// sendPhotoFile sends the file named in a column of photos (preview_path, work_path, path, client_file).
func (s *Server) sendPhotoFile(w http.ResponseWriter, r *http.Request, col string) error {
	id, err := pathInt(r, "id")
	if err != nil {
		return err
	}
	pool, err := s.db.get(r.Context())
	if err != nil {
		return err
	}
	row, err := one(r.Context(), pool, "SELECT "+col+" AS file FROM photos WHERE id = $1", id)
	if err != nil {
		return err
	}
	sendPrivate(w, r, strOf(row, "file"))
	return nil
}

func sendPrivate(w http.ResponseWriter, r *http.Request, file string) {
	if !exists(file) {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	serveFile(w, r, file, "private, max-age=3600")
}

// moveFile renames; to another drive it copies, then removes the source.
func moveFile(src, dest string) error {
	err := os.Rename(src, dest)
	if err == nil || !isOtherDrive(err) {
		return err
	}
	if err := copyFile(src, dest); err != nil {
		return err
	}
	return os.Remove(src)
}

// copyFile never overwrites; a copy that fails is removed.
func copyFile(src, dest string) (err error) {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	st, err := in.Stat()
	if err != nil {
		return err
	}
	out, err := os.OpenFile(dest, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
	if err != nil {
		return err
	}
	defer func() {
		if e := out.Close(); err == nil {
			err = e
		}
		if err == nil {
			err = os.Chtimes(dest, st.ModTime(), st.ModTime())
		}
		if err != nil {
			_ = os.Remove(dest)
		}
	}()
	if _, err = io.Copy(out, in); err != nil {
		return err
	}
	return out.Sync()
}

type move struct{ from, to string }

// undoMoves puts files back after a failure, the last one first.
func undoMoves(done []move) {
	for i := len(done) - 1; i >= 0; i-- {
		if err := moveFile(done[i].to, done[i].from); err != nil {
			log.Printf("could not put a file back (%s is still at %s): %v", done[i].from, done[i].to, err)
		}
	}
}

// python prepares a script; it ends when this server ends. extraEnv: "NAME=value".
func (s *Server) python(ctx context.Context, dir string, args []string, extraEnv ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, s.cfg.Python, args...)
	cmd.Dir = dir
	cmd.Env = append(append(os.Environ(), "PYTHONIOENCODING=utf-8"), extraEnv...)
	cmd.WaitDelay = 10 * time.Second
	hideConsole(cmd)
	return cmd
}

func start(cmd *exec.Cmd) error {
	if err := cmd.Start(); err != nil {
		return err
	}
	tieToServer(cmd.Process)
	return nil
}

// runScript runs a Python script to its end and returns what it printed. On failure the error
// is the last line it printed.
func (s *Server) runScript(dir string, timeout time.Duration, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	cmd := s.python(ctx, dir, args)
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	err := start(cmd)
	if err == nil {
		err = cmd.Wait()
	}
	if err == nil {
		return stdout.String(), nil
	}
	why := err.Error()
	if ctx.Err() != nil {
		why = "it took too long"
	} else if t := strings.TrimSpace(stderr.String()); t != "" {
		why = lastLine(t)
	} else if t := strings.TrimSpace(stdout.String()); t != "" {
		why = lastLine(t)
	}
	return stdout.String(), &HTTPError{400, why}
}
