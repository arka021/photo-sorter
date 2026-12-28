package api

// Guest photo delivery (guest_app/, FastAPI on GUEST_PORT) is a separate program; this only shows
// its QR codes. The phone address comes from the running Cloudflare quick tunnel, which tells its
// own address on its local metrics port (127.0.0.1:20241-20245/quicktunnel), so the QR is right
// even after it changes.

import (
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"time"
)

var slugRE = regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)

func tunnelAddress() string {
	client := http.Client{Timeout: 800 * time.Millisecond}
	for port := 20241; port <= 20245; port++ {
		res, err := client.Get(fmt.Sprintf("http://127.0.0.1:%d/quicktunnel", port))
		if err != nil {
			continue // not this port
		}
		var d struct{ Hostname string }
		err = json.NewDecoder(res.Body).Decode(&d)
		res.Body.Close()
		if err == nil && res.StatusCode == 200 && d.Hostname != "" {
			return "https://" + d.Hostname
		}
	}
	return ""
}

func (s *Server) guestAppRunning() bool {
	client := http.Client{Timeout: 1500 * time.Millisecond}
	res, err := client.Get(fmt.Sprintf("http://127.0.0.1:%d/static/event.js", s.cfg.GuestPort))
	if err != nil {
		return false
	}
	res.Body.Close()
	return res.StatusCode < 300
}

func (s *Server) getGuestEvents(w http.ResponseWriter, r *http.Request) error {
	pool, err := s.db.get(r.Context())
	if err != nil {
		return err
	}
	events, err := query(r.Context(), pool, `
		SELECT e.id, e.slug, e.name, count(g.id)::int AS guests
		FROM guest_events e LEFT JOIN guest_visitors g ON g.event_id = e.id
		GROUP BY e.id ORDER BY e.created_at DESC`)
	if hasCode(err, "42P01") { // guest tables not created yet (database/guest_schema.sql)
		events, err = []J{}, nil
	}
	if err != nil {
		return err
	}
	running := make(chan bool, 1)
	go func() { running <- s.guestAppRunning() }()
	tunnel := tunnelAddress()
	return ok(w, J{"events": events, "tunnel": strOrNil(tunnel),
		"guestApp": J{"running": <-running, "local": fmt.Sprintf("http://127.0.0.1:%d", s.cfg.GuestPort)}})
}

// (re)make the QR code of an event for the tunnel's current address: guest_app/make_qr.py
func (s *Server) postGuestQR(w http.ResponseWriter, r *http.Request) error {
	body, err := readBody(w, r)
	if err != nil {
		return err
	}
	slug := text(body["slug"])
	if !slugRE.MatchString(slug) {
		return fail(400, "Not a valid event")
	}
	base := tunnelAddress()
	if base == "" {
		return fail(409, "The tunnel is not running, so phones cannot reach the guest page. Start it first.")
	}
	if _, err := s.runScript(s.cfg.GuestAppDir, time.Minute, "make_qr.py", slug, base); err != nil {
		return err
	}
	return ok(w, J{"link": base + "/event/" + slug, "image": fmt.Sprintf("/api/guest/qr-files/%s.png?v=%d", slug, time.Now().UnixMilli())})
}
