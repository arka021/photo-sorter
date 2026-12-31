package api

// Daily database backup while the app is open: ai/backup_db.py --if-older 24 once an hour (it does
// nothing when the newest automatic copy is younger than a day). Imports make one first as well.

import (
	"log"
	"strings"
	"time"
)

func (s *Server) backupDaily() {
	time.Sleep(2 * time.Minute) // let the database container start first
	failed := false
	for ; ; time.Sleep(time.Hour) {
		out, err := s.runScript(s.cfg.AIDir, 30*time.Minute, "backup_db.py", "--if-older", "24")
		if err != nil {
			if !failed { // say it once, not every hour
				log.Printf("daily database backup: %v", err)
			}
			failed = true
			continue
		}
		failed = false
		if strings.HasPrefix(out, "Database backed up") {
			log.Print(strings.TrimSpace(out))
		}
	}
}
