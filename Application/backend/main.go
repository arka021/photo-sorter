// Photo Sorter web app: a Go HTTP server on top of the same PostgreSQL database the Python
// pipeline (../ai) writes to.
//
//   - JSON API for clients, events, photos, people and duplicate groups
//
//   - serves the React page (../frontend/dist), preview images and originals
//
//   - runs the pipeline as Python child processes and streams progress (Server-Sent Events)
//
//     internal/config   folders, .env, port, Python
//     internal/api      routes (server.go), handlers and data rules, one file per subject
package main

import (
	"log"
	"net"
	"net/http"
	"os"
	"strconv"
	"time"

	"photo-sorter/backend/internal/api"
	"photo-sorter/backend/internal/config"
)

func main() {
	log.SetFlags(0)
	cfg, err := config.Load()
	if err != nil {
		log.Fatal(err)
	}
	srv, err := api.New(cfg)
	if err != nil {
		log.Fatal(err)
	}
	ln, err := net.Listen("tcp", net.JoinHostPort(cfg.Host, strconv.Itoa(cfg.Port)))
	if err != nil {
		log.Fatalf("Could not start on port %d (is Photo Sorter already running?): %v", cfg.Port, err)
	}
	shown := cfg.Host
	if shown == "0.0.0.0" {
		shown = "localhost"
	}
	log.Printf("Photo Sorter web app: http://%s:%d", shown, cfg.Port)
	log.Printf("Python for pipeline steps: %s", cfg.Python)
	srv.Start()

	// no write timeout: progress streams stay open, and big originals can take a while
	server := &http.Server{Handler: srv.Handler(), ReadHeaderTimeout: 10 * time.Second}
	if err := server.Serve(ln); err != nil {
		log.Println(err)
		os.Exit(1)
	}
}
