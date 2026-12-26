"""
One exiftool process for a whole run (-stay_open mode), instead of starting exiftool
again for every file. Starting exiftool (a Perl program) costs about 0.6 s on Windows;
with 2-3 calls per RAW photo that was most of the time of the slow steps.

How -stay_open works:
    exiftool -stay_open True -@ -
starts exiftool and leaves it running, reading its arguments from stdin ("-@ -"), one
per line. After the arguments of one command we write "-execute<N>"; exiftool runs that
command, prints its output, then "{ready<N>}" on its own line, and waits for the next.
So we read stdout up to that marker. "-stay_open False" tells it to finish and exit.
If Python dies without closing it, stdin closes and exiftool exits by itself too.

    from exif_tool import ExifToolSession

    with ExifToolSession() as et:                      # started here ...
        for record in et.json(paths, ["-DateTimeOriginal"]):   # -json, many files at once
            ...
        data = et.run("-b", "-PreviewImage", raw_path)          # bytes
    # ... and closed here, also after an error

Scripts that only need it now and then (load_image in analyze_photos.py) use the shared
`exiftool` session below: it starts on first use and closes when Python exits.
"""

import atexit
import json
import os
import re
import subprocess
import threading


class ExifToolSession:
    def __init__(self, executable="exiftool"):
        self.executable = executable
        self.proc = None
        self.count = 0
        self.lock = threading.Lock()  # one command at a time (face_worker and guest app use threads)
        atexit.register(self.close)

    # ---- with-block: start on enter, always close on exit ----
    def __enter__(self):
        with self.lock:
            self._ensure_started()
        return self

    def __exit__(self, *exc):
        self.close()
        return False  # an error inside the with-block still goes up

    def _ensure_started(self):
        if self.proc is None or self.proc.poll() is not None:
            self.proc = subprocess.Popen(
                # -common_args: added to every command. -charset filename=utf8: file names are
                # sent as UTF-8, so names with Bengali letters or symbols work on Windows.
                [self.executable, "-stay_open", "True", "-@", "-",
                 "-common_args", "-charset", "filename=utf8"],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,  # messages like "File not found": handled below instead
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )

    def run(self, *args) -> bytes:
        """Run one exiftool command; returns what it printed (bytes)."""
        with self.lock:
            self._ensure_started()
            self.count += 1
            marker = re.compile(rb"\{ready%d\}\r?\n$" % self.count)
            lines = [os.fspath(a) for a in args] + [f"-execute{self.count}", ""]
            try:
                self.proc.stdin.write("\n".join(lines).encode("utf-8"))
                self.proc.stdin.flush()
                out = bytearray()
                fd = self.proc.stdout.fileno()
                while True:
                    chunk = os.read(fd, 1 << 16)
                    if not chunk:
                        raise RuntimeError("exiftool stopped unexpectedly")
                    out += chunk
                    m = marker.search(out, max(0, len(out) - 40))  # the marker ends the output
                    if m:
                        return bytes(out[: m.start()])
            except (OSError, RuntimeError):
                self._kill()  # a fresh exiftool is started for the next command
                raise

    def text(self, *args) -> str:
        return self.run(*args).decode("utf-8", "replace").strip()

    def json(self, paths, tags):
        """Tags of many files in one command (-json -n). A file exiftool can't read comes back
        with an "Error" entry or not at all; the other files are not affected."""
        if not paths:
            return []
        out = self.text("-json", "-n", *tags, *[os.fspath(p) for p in paths])
        return json.loads(out or "[]")

    def close(self):
        with self.lock:
            if self.proc and self.proc.poll() is None:
                try:
                    self.proc.stdin.write(b"-stay_open\nFalse\n")
                    self.proc.stdin.flush()
                    self.proc.wait(timeout=5)
                except Exception:  # noqa: BLE001
                    self._kill()
            self.proc = None

    def _kill(self):
        if self.proc:
            self.proc.kill()
            self.proc.wait()
        self.proc = None


# shared session for load_image() and friends (see the docstring)
exiftool = ExifToolSession()
