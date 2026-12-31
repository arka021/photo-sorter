package api

// Guest photo delivery (guest_app/, FastAPI on GUEST_PORT) is a separate program; this only shows
// its QR codes. The phone address comes from the running Cloudflare quick tunnel, which tells its
// own address on its local metrics port (127.0.0.1:20241-20245/quicktunnel), so the QR is right
// even after it changes.

import (
	"crypto/rand"
	"encoding/json"
	"fmt"
	"math"
	"net"
	"net/http"
	"regexp"
	"strings"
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

// wifiAddress is the guest app's address for phones on the same Wi-Fi, when no tunnel runs:
// only when GUEST_HOST in .env lets other devices in (0.0.0.0, or this PC's own network address).
// The phone uses its normal camera there (a live camera needs https), so the selfie still works.
func (s *Server) wifiAddress() string {
	host := s.cfg.GuestHost
	if host != "0.0.0.0" {
		ip := net.ParseIP(host)
		if ip == nil || !ip.IsPrivate() {
			return ""
		}
		return fmt.Sprintf("http://%s:%d", ip, s.cfg.GuestPort)
	}
	// the address this PC uses on its network (a UDP "connection" sends nothing)
	conn, err := net.Dial("udp4", "192.0.2.1:9")
	if err != nil {
		return ""
	}
	defer conn.Close()
	ip := conn.LocalAddr().(*net.UDPAddr).IP
	if !ip.IsPrivate() {
		return ""
	}
	return fmt.Sprintf("http://%s:%d", ip, s.cfg.GuestPort)
}

// phoneAddress is where the QR code points: the permanent tunnel's fixed address (GUEST_PUBLIC_URL),
// else a quick tunnel (https, anywhere, a new address each time), else the Wi-Fi address
func (s *Server) phoneAddress() string {
	if s.cfg.GuestPublicURL != "" {
		return s.cfg.GuestPublicURL
	}
	if t := tunnelAddress(); t != "" {
		return t
	}
	return s.wifiAddress()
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
		SELECT e.id, e.slug, e.name, e.client_id, c.name AS client_name, count(g.id)::int AS guests
		FROM guest_events e LEFT JOIN clients c ON c.id = e.client_id LEFT JOIN guest_visitors g ON g.event_id = e.id
		GROUP BY e.id, c.name ORDER BY e.client_id IS NULL, e.created_at DESC`)
	if err != nil {
		return err
	}
	running := make(chan bool, 1)
	go func() { running <- s.guestAppRunning() }()
	tunnel := s.cfg.GuestPublicURL
	if tunnel == "" {
		tunnel = tunnelAddress()
	}
	return ok(w, J{"events": events, "tunnel": strOrNil(tunnel), "wifi": strOrNil(s.wifiAddress()),
		"guestApp": J{"running": <-running, "local": fmt.Sprintf("http://127.0.0.1:%d", s.cfg.GuestPort)}})
}

var notSlug = regexp.MustCompile(`[^a-z0-9]+`)

// guestSlug is the event's part of the link: the name in simple letters and a random end, so nobody
// can guess another event's link. A name in another script gives "event-<random>".
func guestSlug(name string) string {
	word := strings.Trim(notSlug.ReplaceAllString(strings.ToLower(name), "-"), "-")
	word = strings.Trim(word[:min(len(word), 40)], "-")
	if word == "" {
		word = "event"
	}
	return word + "-" + strings.ToLower(rand.Text()[:8])
}

// make the guest event of a client: { clientId, name }. One client has one event.
func (s *Server) postGuestEvent(w http.ResponseWriter, r *http.Request) error {
	body, err := readBody(w, r)
	if err != nil {
		return err
	}
	id, valid := number(body["clientId"])
	if !valid || id != math.Trunc(id) || id < 1 || id > math.MaxInt32 {
		return fail(400, "Choose a client")
	}
	pool, err := s.db.get(r.Context())
	if err != nil {
		return err
	}
	client, err := one(r.Context(), pool, "SELECT name FROM clients WHERE id = $1", int(id))
	if err != nil {
		return err
	}
	if client == nil {
		return fail(404, "Client not found")
	}
	name := strings.TrimSpace(text(body["name"]))
	if name == "" {
		name = strOf(client, "name")
	}
	if len([]rune(name)) > 100 {
		return fail(400, "The name is too long (100 letters at most)")
	}
	event, err := one(r.Context(), pool,
		"INSERT INTO guest_events (slug, name, client_id) VALUES ($1, $2, $3) ON CONFLICT (client_id) DO NOTHING RETURNING id, slug, name",
		guestSlug(name), name, int(id))
	if err != nil {
		return err
	}
	if event == nil {
		return fail(409, "%s already has a guest event", strOf(client, "name"))
	}
	return ok(w, event)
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
	base := s.phoneAddress()
	if base == "" {
		return fail(409, "Phones cannot reach the guest page yet: start the tunnel, or set GUEST_HOST=0.0.0.0 in .env for phones on the same Wi-Fi.")
	}
	if _, err := s.runScript(s.cfg.GuestAppDir, time.Minute, "make_qr.py", slug, base); err != nil {
		return err
	}
	return ok(w, J{"link": base + "/event/" + slug, "image": fmt.Sprintf("/api/guest/qr-files/%s.png?v=%d", slug, time.Now().UnixMilli())})
}
