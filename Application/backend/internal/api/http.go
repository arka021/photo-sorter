package api

// Small helpers shared by every handler: errors, JSON in and out, static files, and reading
// loosely typed values from request bodies.

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// J is a JSON object: a request body, a database row or an answer.
type J = map[string]any

// HTTPError is an error with an HTTP status; its message is shown to the user.
type HTTPError struct {
	Status int
	Msg    string
}

func (e *HTTPError) Error() string { return e.Msg }

func fail(status int, format string, args ...any) error {
	return &HTTPError{status, fmt.Sprintf(format, args...)}
}

func init() {
	// On Windows, Go takes file types from the registry, which other programs change.
	for ext, t := range map[string]string{
		".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
		".json": "application/json", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".woff2": "font/woff2",
		".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp",
		".mp4": "video/mp4", ".m4v": "video/x-m4v", ".mov": "video/quicktime", ".webm": "video/webm", ".mkv": "video/x-matroska",
		".avi": "video/x-msvideo", ".3gp": "video/3gpp", ".m4a": "audio/mp4", ".mp3": "audio/mpeg", ".wav": "audio/wav",
	} {
		if err := mime.AddExtensionType(ext, t); err != nil {
			panic(err)
		}
	}
}

func writeJSON(w http.ResponseWriter, status int, v any) error {
	data, err := toJSON(v)
	if err != nil {
		return err
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write(data) // the browser went away: nothing to do
	return nil
}

func ok(w http.ResponseWriter, v any) error { return writeJSON(w, http.StatusOK, v) }

func toJSON(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimRight(buf.Bytes(), "\n"), nil
}

type handler func(w http.ResponseWriter, r *http.Request) error

// wrap turns a returned error into a JSON answer { error }.
func wrap(fn handler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		// a closed tab must not stop a move halfway
		r = r.WithContext(context.WithoutCancel(r.Context()))
		// Read what the handler left of the request: closing a connection with unread data makes
		// Windows throw away the answer too.
		defer func() { _, _ = io.CopyN(io.Discard, r.Body, 1<<20) }()
		err := fn(w, r)
		if err == nil {
			return
		}
		status, msg := http.StatusInternalServerError, errText(err)
		var he *HTTPError
		var tooBig *http.MaxBytesError
		switch {
		case errors.As(err, &he):
			status = he.Status
		case errors.As(err, &tooBig):
			status, msg = http.StatusRequestEntityTooLarge, "The file is too large"
		case isOffline(err):
			status, msg = http.StatusServiceUnavailable, "Database unavailable: "+msg
		}
		if e := writeJSON(w, status, J{"error": msg}); e != nil {
			log.Println("could not answer:", e)
		}
	}
}

func isType(r *http.Request, prefix string) bool {
	t, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	return strings.HasPrefix(t, prefix)
}

// readBody reads a JSON object. Only application/json is accepted (else the body counts as empty):
// other web sites cannot send that type to this server without the browser asking first.
func readBody(w http.ResponseWriter, r *http.Request) (J, error) {
	if !isType(r, "application/json") {
		return J{}, nil
	}
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 10<<20))
	if err != nil {
		return nil, err
	}
	if len(bytes.TrimSpace(data)) == 0 {
		return J{}, nil
	}
	var v any
	if err := json.Unmarshal(data, &v); err != nil {
		return nil, fail(400, "The request is not valid JSON")
	}
	return obj(v), nil
}

// readUpload reads an uploaded file; empty when its type does not start with prefix.
func readUpload(w http.ResponseWriter, r *http.Request, prefix string, limit int64) ([]byte, error) {
	if !isType(r, prefix) {
		return nil, nil
	}
	return io.ReadAll(http.MaxBytesReader(w, r.Body, limit))
}

// ---- loosely typed values ----

// obj returns v as a JSON object; anything else gives an empty one.
func obj(v any) J {
	if m, is := v.(map[string]any); is && m != nil {
		return m
	}
	return J{}
}

func list(v any) []any {
	l, _ := v.([]any)
	return l
}

// text gives a value as a string ("" for nothing).
func text(v any) string {
	switch x := v.(type) {
	case nil:
		return ""
	case string:
		return x
	case float64:
		return strconv.FormatFloat(x, 'f', -1, 64)
	}
	return fmt.Sprint(v)
}

func trimmed(v any) string { return strings.TrimSpace(text(v)) }

// strOrNil keeps an empty string out of the answer.
func strOrNil(v any) any {
	if s := text(v); s != "" {
		return s
	}
	return nil
}

func number(v any) (float64, bool) {
	switch x := v.(type) {
	case float64:
		return x, true
	case int:
		return float64(x), true
	case string:
		f, err := strconv.ParseFloat(strings.TrimSpace(x), 64)
		return f, err == nil && !math.IsNaN(f) && !math.IsInf(f, 0)
	}
	return 0, false
}

func truthy(v any) bool {
	switch x := v.(type) {
	case nil:
		return false
	case bool:
		return x
	case string:
		return x != ""
	case float64:
		return x != 0
	}
	return true
}

var leadingInt = regexp.MustCompile(`^\s*[+-]?\d+`)

// optInt reads a whole number; nil when there is none.
func optInt(v any) (*int, error) {
	switch x := v.(type) {
	case nil:
		return nil, nil
	case int:
		return &x, nil
	case float64:
		if math.Abs(x) <= math.MaxInt32 {
			n := int(x)
			return &n, nil
		}
	case string:
		if x == "" {
			return nil, nil
		}
		if n, err := strconv.ParseInt(strings.TrimSpace(leadingInt.FindString(x)), 10, 32); err == nil {
			i := int(n)
			return &i, nil
		}
	}
	return nil, fail(400, "Not a valid number: %s", text(v))
}

func queryInt(r *http.Request, name string) (*int, error) { return optInt(r.URL.Query().Get(name)) }

func pathInt(r *http.Request, name string) (int, error) {
	n, err := optInt(r.PathValue(name))
	if err == nil && n == nil {
		err = fail(400, "Not a valid number")
	}
	if err != nil {
		return 0, err
	}
	return *n, nil
}

// photoIDs reads ids from the browser: whole numbers above 0, no repeats, at least one.
func photoIDs(v any) ([]int, error) {
	seen := map[int]bool{}
	ids := []int{}
	for _, x := range list(v) {
		f, is := x.(float64)
		if !is || f != math.Trunc(f) || f < 1 || f > math.MaxInt32 {
			return nil, fail(400, "Pick at least one photo")
		}
		if id := int(f); !seen[id] {
			seen[id] = true
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 {
		return nil, fail(400, "Pick at least one photo")
	}
	return ids, nil
}

func same(a, b *int) bool { return a == b || (a != nil && b != nil && *a == *b) }

func plural(n int, word string) string {
	if n == 1 {
		return fmt.Sprintf("%d %s", n, word)
	}
	return fmt.Sprintf("%d %ss", n, word)
}

func isoTime(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }

// newID: the time and some random letters, both in base 36.
func newID() string {
	return strconv.FormatInt(time.Now().UnixMilli(), 36) + "-" + strings.ToLower(rand.Text()[:6])
}

func lastLine(s string) string {
	s = strings.TrimSpace(s)
	return strings.TrimSpace(s[strings.LastIndexByte(s, '\n')+1:])
}

// ---- files ----

// serveFile sends one file (ranges and "not modified" included). Folders and missing files: 404.
func serveFile(w http.ResponseWriter, r *http.Request, file, cache string) {
	f, err := os.Open(file)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || !st.Mode().IsRegular() {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", cache)
	http.ServeContent(w, r, filepath.Base(file), st.ModTime(), f)
}

// localPath: rel inside dir, or "" when it is not a plain relative path (.., C:, hidden files, ...).
func localPath(dir, rel string) string {
	if rel == "" || strings.ContainsAny(rel, `\:`) || strings.HasPrefix(rel, ".") || strings.Contains(rel, "/.") ||
		!filepath.IsLocal(filepath.FromSlash(rel)) {
		return ""
	}
	return filepath.Join(dir, filepath.FromSlash(rel))
}

// static serves the files of a folder under prefix; never a folder listing.
func static(dir, prefix string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		file := localPath(dir, strings.TrimPrefix(r.URL.Path, prefix))
		if file == "" {
			http.NotFound(w, r)
			return
		}
		serveFile(w, r, file, "public, max-age=0")
	}
}
