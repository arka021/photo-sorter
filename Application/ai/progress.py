"""
Progress for the web app's import page, printed by the pipeline scripts as machine-readable
lines on stdout. The web server (web/server.js) reads them and sends them to the browser.

    PROGRESS<TAB>{"done": 120, "total": 1359, "bytes": 2512000000, "file": "ARP08344.JPG", "errors": 0}
    PHOTOS<TAB>[{"id": 6520, "name": "ARP08344.JPG", "status": "done"}, ...]

- At most one PROGRESS line every 0.5 s, however fast photos go by (the browser would slow
  down with one update per photo). The last state is always printed at the end.
- Finished photos are collected and printed together with the next PROGRESS line, as one
  PHOTOS line: their ids only, never the pictures (the page loads /api/photos/<id>/preview).
- Only when the web server asks for it (environment PHOTO_SORTER_PROGRESS=1); run by hand
  in a terminal, the scripts print just their usual "done 40/1359" lines.

    progress = Progress(total=len(rows))
    for ...:
        progress.working_on(name)                          # the file being done now
        ...
        progress.photo(photo_id, name, "done")             # after its preview is on disk
        progress.advance(nbytes=len(data))                 # or advance(error=True)
    progress.finish()
"""

import json
import os
import sys
import threading
import time

ENABLED = os.getenv("PHOTO_SORTER_PROGRESS") == "1"
EVERY = 0.5  # seconds between two PROGRESS lines


class Progress:
    def __init__(self, total, every=EVERY, enabled=ENABLED, out=None, hold=False):
        self.total = total
        self.done = 0
        self.bytes = 0
        self.errors = 0
        self.file = None
        self.every = every
        self.enabled = enabled
        self.out = out or sys.stdout
        self.photos = []          # finished photos not sent yet
        # hold=True: photos wait in `unsaved` until saved() is called after the database commit,
        # so the page never asks for a preview the server can't find yet
        self.hold = hold
        self.unsaved = []
        self.last = 0.0           # when the last PROGRESS line was printed
        self.lock = threading.Lock()

    def working_on(self, name):
        self.file = name
        self._maybe_send()

    def photo(self, photo_id, name, status, error=None):
        """status: "done", "duplicate" (same file as an earlier photo) or "error"."""
        item = {"id": photo_id, "name": name, "status": status}
        if error:
            item["error"] = str(error)[:200]
        with self.lock:
            (self.unsaved if self.hold else self.photos).append(item)

    def saved(self):
        """The database commit is done: held photos can be sent."""
        with self.lock:
            self.photos.extend(self.unsaved)
            self.unsaved = []

    def advance(self, nbytes=0, error=False):
        """One more photo finished (well or not); nbytes = how much of the original was read."""
        with self.lock:
            self.done += 1
            self.bytes += nbytes
            self.errors += bool(error)
        self._maybe_send()

    def finish(self):
        self.file = None
        self._send()

    # ---- printing ----
    def _maybe_send(self):
        if time.monotonic() - self.last >= self.every:
            self._send()

    def _send(self):
        if not self.enabled:
            return
        with self.lock:
            self.last = time.monotonic()
            state = {"done": self.done, "total": self.total, "bytes": self.bytes,
                     "file": self.file, "errors": self.errors}
            photos, self.photos = self.photos, []
            lines = []
            if photos:
                lines.append("PHOTOS\t" + json.dumps(photos, ensure_ascii=False))
            lines.append("PROGRESS\t" + json.dumps(state, ensure_ascii=False))
            # one write, so the two lines can't be split by another thread's output
            self.out.write("\n".join(lines) + "\n")
            self.out.flush()
