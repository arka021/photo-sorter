"""
Back up the database: Data/db-backups/auto-<date>-<time>.dump (pg_dump custom format, restore with
pg_restore). Only the last DB_BACKUP_KEEP (default 7) automatic backups are kept; backups made by
hand (any other name) are never removed.

Runs as the first step of every import, and once a day from the web app (backend: backup.go).
Uses pg_dump inside the Docker container (DB_CONTAINER, default photo-sorter-db) when it runs, else
a pg_dump on this PC (PostgreSQL installed without Docker). The password is passed to pg_dump in
its environment, never on the command line.

Usage (from the ai folder, venv active):
    python backup_db.py              # back up now
    python backup_db.py --if-older 24    # only if the newest automatic backup is older than 24 hours
"""

import os
import shutil
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path

from paths import DATA_DIR
from scan_exif import load_config

FOLDER = DATA_DIR / "db-backups"
KEEP = int(os.getenv("DB_BACKUP_KEEP", "7"))
CONTAINER = os.getenv("DB_CONTAINER", "photo-sorter-db")


def newest_age_hours():
    files = sorted(FOLDER.glob("auto-*.dump"), key=lambda f: f.stat().st_mtime)
    return (time.time() - files[-1].stat().st_mtime) / 3600 if files else None


def container_running():
    if not shutil.which("docker"):
        return False
    r = subprocess.run(["docker", "inspect", "-f", "{{.State.Running}}", CONTAINER],
                       capture_output=True, text=True, check=False)
    return r.returncode == 0 and r.stdout.strip() == "true"


def local_pg_dump():
    """pg_dump of a PostgreSQL installed on this PC: on PATH, or in its usual Windows folder."""
    found = shutil.which("pg_dump")
    if found:
        return found
    tools = sorted(Path(os.getenv("ProgramFiles", r"C:\Program Files"), "PostgreSQL").glob("*/bin/pg_dump.exe"),
                   key=lambda p: int("".join(c for c in p.parent.parent.name if c.isdigit()) or 0), reverse=True)
    return str(tools[0]) if tools else None


def dump(target: Path):
    cfg = load_config()
    if container_running():
        # inside the container the database is local; its own user and password are known there
        cmd = ["docker", "exec", "-e", f"PGPASSWORD={cfg['password']}", CONTAINER,
               "pg_dump", "-U", cfg["user"], "-d", cfg["dbname"], "-Fc"]
        env = dict(os.environ, MSYS_NO_PATHCONV="1")
    elif local_pg_dump():
        cmd = [local_pg_dump(), "-h", cfg["host"], "-p", str(cfg["port"]), "-U", cfg["user"], "-d", cfg["dbname"], "-Fc"]
        env = dict(os.environ, PGPASSWORD=cfg["password"])
    else:
        raise SystemExit("No database to back up: the Docker container is not running and pg_dump is not installed")
    part = target.with_suffix(".part")
    with part.open("wb") as out:
        r = subprocess.run(cmd, stdout=out, stderr=subprocess.PIPE, env=env, check=False)
    if r.returncode != 0 or part.stat().st_size < 1024:
        part.unlink(missing_ok=True)
        raise SystemExit(f"Backup failed: {r.stderr.decode(errors='replace').strip()[-300:]}")
    part.rename(target)


def prune():
    autos = sorted(FOLDER.glob("auto-*.dump"), key=lambda f: f.stat().st_mtime)
    for old in autos[:-KEEP] if KEEP > 0 else []:
        old.unlink(missing_ok=True)
        print(f"  old backup removed: {old.name}")


def main():
    FOLDER.mkdir(parents=True, exist_ok=True)
    if "--if-older" in sys.argv:
        hours = float(sys.argv[sys.argv.index("--if-older") + 1])
        age = newest_age_hours()
        if age is not None and age < hours:
            print(f"Newest automatic backup is {age:.1f} hours old: nothing to do")
            return
    target = FOLDER / f"auto-{datetime.now():%Y%m%d-%H%M%S}.dump"
    dump(target)
    print(f"Database backed up: {target} ({target.stat().st_size / 2**20:.1f} MB)")
    prune()


if __name__ == "__main__":
    main()
