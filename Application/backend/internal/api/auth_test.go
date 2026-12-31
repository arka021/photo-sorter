package api

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

func guarded(password string) http.Handler {
	return newGuard(password).wrapHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("app"))
	}))
}

func call(h http.Handler, method, path, from string, body url.Values, cookie *http.Cookie) *httptest.ResponseRecorder {
	var r *http.Request
	if body != nil {
		r = httptest.NewRequest(method, path, strings.NewReader(body.Encode()))
		r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	} else {
		r = httptest.NewRequest(method, path, nil)
	}
	r.RemoteAddr = from
	if cookie != nil {
		r.AddCookie(cookie)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

const phone = "192.168.0.105:50000"

func TestGuardThisPCNeedsNoLogin(t *testing.T) {
	for _, from := range []string{"127.0.0.1:1234", "[::1]:1234"} {
		if w := call(guarded(""), "GET", "/api/clients", from, nil, nil); w.Body.String() != "app" {
			t.Errorf("from %s: %d %q", from, w.Code, w.Body.String())
		}
	}
}

func TestGuardRefusesOtherDevicesWithoutPassword(t *testing.T) {
	for _, pw := range []string{"", "short", "change_me", "CHANGE_ME"} {
		if w := call(guarded(pw), "GET", "/", phone, nil, nil); w.Code != 403 {
			t.Errorf("password %q: got %d, want 403", pw, w.Code)
		}
	}
	// a made-up header does not make a request local
	r := httptest.NewRequest("GET", "/", nil)
	r.RemoteAddr, r.Host = phone, "localhost"
	r.Header.Set("X-Forwarded-For", "127.0.0.1")
	w := httptest.NewRecorder()
	guarded("").ServeHTTP(w, r)
	if w.Code != 403 {
		t.Errorf("X-Forwarded-For: got %d", w.Code)
	}
}

func TestGuardLogin(t *testing.T) {
	h := guarded("a good password")
	if w := call(h, "GET", "/people", phone, nil, nil); w.Code != 303 || w.Header().Get("Location") != "/login?next=%2Fpeople" {
		t.Fatalf("page: %d %s", w.Code, w.Header().Get("Location"))
	}
	if w := call(h, "GET", "/api/clients", phone, nil, nil); w.Code != 401 {
		t.Fatalf("api: %d", w.Code)
	}
	if w := call(h, "POST", "/login", phone, url.Values{"password": {"wrong one"}}, nil); w.Code != 200 || !strings.Contains(w.Body.String(), "Wrong password") {
		t.Fatalf("wrong password: %d", w.Code)
	}
	w := call(h, "POST", "/login?next=%2Fpeople", phone, url.Values{"password": {"a good password"}}, nil)
	if w.Code != 303 || w.Header().Get("Location") != "/people" {
		t.Fatalf("login: %d %s", w.Code, w.Header().Get("Location"))
	}
	cookie := w.Result().Cookies()[0]
	if !cookie.HttpOnly || cookie.SameSite != http.SameSiteStrictMode {
		t.Errorf("cookie flags: %+v", cookie)
	}
	if w := call(h, "GET", "/api/clients", phone, nil, cookie); w.Body.String() != "app" {
		t.Errorf("with cookie: %d", w.Code)
	}
	// a cookie of another password, or a changed one, does not work
	if w := call(guarded("another password"), "GET", "/api/clients", phone, nil, cookie); w.Code != 401 {
		t.Errorf("other password's cookie: %d", w.Code)
	}
	bad := *cookie
	bad.Value = "99999999999." + strings.SplitN(cookie.Value, ".", 2)[1]
	if w := call(h, "GET", "/api/clients", phone, nil, &bad); w.Code != 401 {
		t.Errorf("changed cookie: %d", w.Code)
	}
}

func TestGuardNoRedirectToOtherSites(t *testing.T) {
	for _, next := range []string{"//evil.example", "https://evil.example", `/\evil.example`, "/login"} {
		if got := urlPath(next); got != "/" {
			t.Errorf("urlPath(%q) = %q", next, got)
		}
	}
}

func TestGuardLocksAfterWrongPasswords(t *testing.T) {
	g := newGuard("a good password")
	for range maxTries {
		g.note("10.0.0.9", false)
	}
	if g.locked("10.0.0.9") == 0 {
		t.Fatal("not locked")
	}
	if g.locked("10.0.0.8") != 0 {
		t.Error("another address is locked too")
	}
}
