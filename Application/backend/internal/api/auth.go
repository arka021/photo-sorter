package api

// Login for other devices (a phone on the same Wi-Fi). On this PC (127.0.0.1 / ::1) the app opens
// as before, without a login. From any other address:
//
//   - WEB_PASSWORD not set in .env (or too short, or "change_me"): refused (403). This app can run
//     scripts and open files on this PC, so it is never open to the network without a password.
//   - WEB_PASSWORD set: /login asks for it once; the browser then keeps a signed cookie for 30 days
//     (or until WEB_PASSWORD changes). After 5 wrong passwords an address waits 10 minutes.
//
// The cookie is HttpOnly and SameSite=Strict, so other websites cannot use it.

import (
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"html"
	"log"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	sessionCookie = "photo_sorter_session"
	sessionDays   = 30
	maxTries      = 5
	lockTime      = 10 * time.Minute
)

type guard struct {
	password string // "" = other devices are refused
	key      []byte // signs the cookie; made from the password, so a new password logs everyone out

	mu    sync.Mutex
	tries map[string]*tryCount
}

type tryCount struct {
	n     int
	until time.Time
}

func newGuard(password string) *guard {
	g := &guard{tries: map[string]*tryCount{}}
	password = strings.TrimSpace(password)
	switch {
	case password == "":
	case len(password) < 8 || strings.EqualFold(password, "change_me"):
		log.Print(`WEB_PASSWORD in .env is too weak (8 characters or more, not "change_me"): other devices are refused`)
	default:
		g.password = password
		sum := sha256.Sum256([]byte("photo-sorter session key\x00" + password))
		g.key = sum[:]
	}
	return g
}

// isLocal: the request comes from this PC. RemoteAddr only: headers can be made up.
func isLocal(r *http.Request) bool {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return false
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func (g *guard) sign(expires int64) string {
	m := hmac.New(sha256.New, g.key)
	m.Write([]byte(strconv.FormatInt(expires, 10)))
	return strconv.FormatInt(expires, 10) + "." + base64.RawURLEncoding.EncodeToString(m.Sum(nil))
}

func (g *guard) validCookie(r *http.Request) bool {
	c, err := r.Cookie(sessionCookie)
	if err != nil || g.password == "" {
		return false
	}
	stamp, _, found := strings.Cut(c.Value, ".")
	expires, err := strconv.ParseInt(stamp, 10, 64)
	if !found || err != nil || time.Now().Unix() > expires {
		return false
	}
	return hmac.Equal([]byte(c.Value), []byte(g.sign(expires)))
}

func (g *guard) rightPassword(given string) bool {
	a, b := sha256.Sum256([]byte(given)), sha256.Sum256([]byte(g.password))
	return subtle.ConstantTimeCompare(a[:], b[:]) == 1
}

func clientIP(r *http.Request) string {
	host, _, _ := net.SplitHostPort(r.RemoteAddr)
	return host
}

// locked: how long this address still has to wait (0: it may try)
func (g *guard) locked(ip string) time.Duration {
	g.mu.Lock()
	defer g.mu.Unlock()
	if t := g.tries[ip]; t != nil && time.Now().Before(t.until) {
		return time.Until(t.until)
	}
	return 0
}

func (g *guard) note(ip string, good bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if good {
		delete(g.tries, ip)
		return
	}
	t := g.tries[ip]
	if t == nil || (!t.until.IsZero() && time.Now().After(t.until)) {
		t = &tryCount{}
		g.tries[ip] = t
	}
	t.n++
	if t.n >= maxTries {
		t.until, t.n = time.Now().Add(lockTime), 0
		log.Printf("login: %d wrong passwords from %s, it waits %v", maxTries, ip, lockTime)
	}
}

// wrapHandler lets this PC through, and other devices only with a login.
func (g *guard) wrapHandler(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if isLocal(r) {
			next.ServeHTTP(w, r)
			return
		}
		w.Header().Set("X-Frame-Options", "DENY")
		if g.password == "" {
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte("Photo Sorter opens only on its own PC.\n\nTo open it from a phone, set WEB_PASSWORD (8 characters or more) in Application/.env and restart the app.\n"))
			return
		}
		switch r.URL.Path {
		case "/login":
			g.login(w, r)
			return
		case "/logout":
			http.SetCookie(w, &http.Cookie{Name: sessionCookie, Value: "", Path: "/", MaxAge: -1, HttpOnly: true, SameSite: http.SameSiteStrictMode})
			http.Redirect(w, r, "/login", http.StatusSeeOther)
			return
		}
		if g.validCookie(r) {
			next.ServeHTTP(w, r)
			return
		}
		if strings.HasPrefix(r.URL.Path, "/api/") {
			_ = writeJSON(w, http.StatusUnauthorized, J{"error": "Log in first: open /login"})
			return
		}
		http.Redirect(w, r, "/login?next="+url.QueryEscape(urlPath(r.URL.RequestURI())), http.StatusSeeOther)
	})
}

// urlPath keeps only a path of this site (no "//other.site" redirects)
func urlPath(p string) string {
	if !strings.HasPrefix(p, "/") || strings.HasPrefix(p, "//") || strings.HasPrefix(p, "/\\") || strings.HasPrefix(p, "/login") {
		return "/"
	}
	return p
}

func (g *guard) login(w http.ResponseWriter, r *http.Request) {
	next := urlPath(r.URL.Query().Get("next"))
	ip := clientIP(r)
	message := ""
	switch r.Method {
	case http.MethodGet, http.MethodHead:
		if g.validCookie(r) {
			http.Redirect(w, r, next, http.StatusSeeOther)
			return
		}
	case http.MethodPost:
		r.Body = http.MaxBytesReader(w, r.Body, 4096)
		if wait := g.locked(ip); wait > 0 {
			message = "Too many wrong passwords. Try again in " + strconv.Itoa(int(wait.Minutes())+1) + " minutes."
			break
		}
		if r.ParseForm() == nil && g.rightPassword(r.PostForm.Get("password")) {
			g.note(ip, true)
			expires := time.Now().Add(sessionDays * 24 * time.Hour).Unix()
			http.SetCookie(w, &http.Cookie{Name: sessionCookie, Value: g.sign(expires), Path: "/", MaxAge: sessionDays * 24 * 3600,
				HttpOnly: true, SameSite: http.SameSiteStrictMode})
			http.Redirect(w, r, next, http.StatusSeeOther)
			return
		}
		g.note(ip, false)
		time.Sleep(time.Second) // slows guessing down
		message = "Wrong password."
	default:
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'")
	if message != "" {
		message = `<p class="err">` + html.EscapeString(message) + `</p>`
	}
	_, _ = w.Write([]byte(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Photo Sorter: log in</title>
<style>
body{font-family:system-ui,sans-serif;background:#f4f4f5;margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center}
form{background:#fff;padding:28px;border-radius:12px;box-shadow:0 2px 12px #0002;width:min(320px,86vw)}
h1{font-size:20px;margin:0 0 6px}p{color:#555;font-size:14px;margin:0 0 16px}
input,button{width:100%;box-sizing:border-box;font-size:16px;padding:11px;border-radius:8px}
input{border:1px solid #ccc;margin-bottom:12px}button{border:0;background:#2563eb;color:#fff;font-weight:600}
.err{color:#b91c1c}
</style></head><body>
<form method="post" action="/login?next=` + html.EscapeString(url.QueryEscape(next)) + `">
<h1>Photo Sorter</h1><p>Enter the password (WEB_PASSWORD in .env).</p>` + message + `
<input type="password" name="password" autocomplete="current-password" autofocus required>
<button type="submit">Log in</button></form></body></html>`))
}
