"""
Build each client's folder in Clients/ from the database (replaces the old sorted/ folder).

    Clients/<Client>/
        <Event>/            the photos of each event (only events that have photos), RAW next to its JPG
        People/<Name>/      hard links to the same files: no extra space
        Backup/Similar/     photos moved away in the web app (Similar, Duplicates, Blurry / eyes);
        Backup/Duplicate/   the web app moves them here and back (Restore), never this script
        Backup/Blur/

Where a photo's file comes from (the source file is only read, never moved or changed):
  - source on the same drive as Clients/: a hard link (no extra space)
  - source on another drive (D:, a card, ...): a copy, checked with SHA-256 before it is used
  - source missing (drive not connected, folder deleted): the copy the old sorted/ folder still
    has, if its name and size match; else the photo waits ("missing") until the source is back
Before copying anything the free space is checked; with --plan nothing is changed.

The database remembers each client's folder name (clients.folder: chosen once, "Dolon (2)" for a
second client with the same name) and where each file is (photos.client_file), so a renamed
event moves its files, and two files with the same name get "name (2).jpg" instead of one
overwriting the other.

    python client_folders.py                     every client
    python client_folders.py --client 3          one client
    python client_folders.py --client 3 --plan   only show what would happen and the space needed
    python client_folders.py --clean-sorted      also remove old sorted/ files that are now in Clients/
                                                 (only when an identical file is there: same file or same SHA-256)
"""

import hashlib
import json
import os
import re
import shutil
import stat
import sys
from collections import Counter, defaultdict
from glob import escape as glob_escape
from pathlib import Path

import psycopg2

from paths import CLIENTS_DIR, ROOT
from scan_exif import load_config

LEGACY_SORTED = ROOT / "sorted"
LEGACY_BACKUPS = {  # old backup folders -> Backup/<name> (rows keep their place in the database)
    "duplicate_backups": (ROOT / "duplicates_backup", "Duplicate"),
    "review_backups": (ROOT / "review_backup", "Blur"),
    "similar_backups": (ROOT / "backup" / "similar", "Similar"),
}
BACKUP_FOLDERS = ("Similar", "Duplicate", "Blur")
RESERVED = {"people", "backup"}  # names of the client folder's own sub-folders
SPACE_MARGIN = 2 * 1024**3  # keep 2 GB free on the drive of Clients/
BAD = '<>:"/\\|?*'


def safe_name(text):
    out = "".join("_" if c in BAD or ord(c) < 32 else c for c in str(text)).strip().rstrip(".")
    return out or "unknown"


def title(text):
    return " ".join(w[:1].upper() + w[1:] for w in str(text).split())


def gb(n):
    return f"{n / 1024**3:.1f} GB"


def sha256(path, chunk=4 * 1024 * 1024):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while block := f.read(chunk):
            h.update(block)
    return h.hexdigest()


def same_file(a, b):
    try:
        return os.path.samefile(a, b)
    except OSError:
        return False


def remove_file(path, search_dir=None):
    """Delete one name of a file. Windows refuses to delete a read-only file (camera cards set that
    flag), so clear it first. Hard links share the flag: the other names of the same file (looked
    for in search_dir) get it back, so only the deleted name loses it."""
    path = Path(path)
    try:
        path.unlink()
        return
    except PermissionError:
        st = path.stat()
        if st.st_mode & stat.S_IWRITE:
            raise
    twins = []
    if st.st_nlink > 1 and search_dir and Path(search_dir).is_dir():
        core = glob_escape(os.path.splitext(re.sub(r"^\d+_", "", path.name))[0])
        twins = [f for f in Path(search_dir).rglob(f"*{core}*")
                 if f.is_file() and same_file(f, path) and str(f).lower() != str(path).lower()]
    os.chmod(path, st.st_mode | stat.S_IWRITE)
    try:
        path.unlink()
    finally:
        for f in twins if not path.exists() else [path]:
            os.chmod(f, st.st_mode)


def same_drive(a, b):
    b = Path(b)
    while not b.exists() and b.parent != b:  # Clients/ may not exist yet: its drive is its parent's
        b = b.parent
    try:
        return os.stat(a).st_dev == os.stat(b).st_dev
    except OSError:
        return False


def copy_verified(src, dest):
    """Copy src to dest; the copy is used only when its SHA-256 equals what was read from src."""
    tmp = dest.with_name(dest.name + ".part")
    h = hashlib.sha256()
    with open(src, "rb") as fi, open(tmp, "wb") as fo:
        while block := fi.read(4 * 1024 * 1024):
            h.update(block)
            fo.write(block)
    if sha256(tmp) != h.hexdigest():
        tmp.unlink(missing_ok=True)
        raise OSError("the copy is not identical to the source")
    shutil.copystat(src, tmp)
    os.replace(tmp, dest)


def event_names(labels):
    """{label: folder name}: "marriage/wedding 14 dec" -> "Wedding 14 Dec", no label -> "Unsorted".
    Two labels that would give the same name keep their main type: "Marriage Others", "Travel Others"."""
    def short(label):
        if not label:
            return "Unsorted"
        main, _, sub = label.partition("/")
        return safe_name(title(sub.strip() or main.strip()))

    def full(label):
        return safe_name(title(label.replace("/", " "))) if label else "Unsorted"

    original = labels
    labels = {(lab or "unsorted").strip() for lab in original}  # no folder = unsorted: one "Unsorted" folder
    names = {lab: short(lab) for lab in labels}
    taken = Counter(n.lower() for n in names.values())
    for lab, n in names.items():
        if taken[n.lower()] > 1 and lab and "/" in lab:
            names[lab] = full(lab)
    # still the same (or a reserved name): add a number
    seen = Counter()
    for lab in sorted(names, key=lambda x: (x is None, x or "")):
        n = names[lab]
        if n.lower() in RESERVED:
            n = f"{n} (event)"
        seen[n.lower()] += 1
        if seen[n.lower()] > 1:
            n = f"{n} ({seen[n.lower()]})"
        names[lab] = n
    return {lab: names[(lab or "unsorted").strip()] for lab in original}


class Claims:
    """File names given out per folder in this run, so two photos never get the same name."""

    def __init__(self):
        self.names = defaultdict(set)

    def claim(self, path):
        self.names[str(path.parent).lower()].add(path.name.lower())

    def free_name(self, folder, name, ours=None):
        """A name in folder for a file called name. ours(path) says whether a file already there
        is this same photo (then the name is reused)."""
        stem, ext = os.path.splitext(name)
        n = 1
        while True:
            cand = folder / (name if n == 1 else f"{stem} ({n}){ext}")
            key = cand.name.lower()
            if key not in self.names[str(folder).lower()]:
                if not cand.exists() or (ours and ours(cand)):
                    self.claim(cand)
                    return cand
            n += 1


class LegacyIndex:
    """Copies the old sorted/<client>/ folder has: (name without the "<id>_" prefix, size) -> path."""

    def __init__(self, client_name):
        self.files = {}
        root = LEGACY_SORTED / safe_name(client_name)
        if not root.is_dir():
            return
        for path in sorted(root.rglob("*"), key=lambda p: ("people" in p.parts, str(p))):
            if path.is_file():
                key = (re.sub(r"^\d+_", "", path.name).lower(), path.stat().st_size)
                self.files.setdefault(key, path)

    def take(self, name, size):
        return self.files.pop((name.lower(), size), None) if size else None


def folder_for(cur, client_id, name, current):
    """The client's folder name: kept once chosen; else Title Case of its name, unique."""
    if current:
        return current
    base = safe_name(title(name))
    cur.execute("SELECT lower(folder) FROM clients WHERE folder IS NOT NULL AND id <> %s", (client_id,))
    used = {r[0] for r in cur.fetchall()}
    n = 1
    while True:
        cand = base if n == 1 else f"{base} ({n})"
        # a folder on disk that no client owns (e.g. left by a deleted client) is not reused either
        if cand.lower() not in used and not (CLIENTS_DIR / cand).exists():
            break
        n += 1
    cur.execute("UPDATE clients SET folder = %s WHERE id = %s", (cand, client_id))
    return cand


def plan_client(cur, client_id, name, folder):
    """What has to happen for one client's files (nothing is changed here)."""
    client_dir = CLIENTS_DIR / folder
    cur.execute(
        """SELECT p.id, p.path, p.file_size, p.client_file, e.label
           FROM photos p LEFT JOIN events e ON e.id = p.event_id
           WHERE p.client_id = %s ORDER BY p.taken_at NULLS LAST, p.id""",
        (client_id,),
    )
    photos = cur.fetchall()
    cur.execute(
        """SELECT c.id, c.photo_id, c.path, c.file_size, c.client_file
           FROM photo_companions c JOIN photos p ON p.id = c.photo_id
           WHERE p.client_id = %s ORDER BY c.id""",
        (client_id,),
    )
    companions = defaultdict(list)
    for row in cur.fetchall():
        companions[row[1]].append(row)
    names = event_names({p[4] for p in photos})

    items = []  # one per file: photo or RAW companion
    for pid, path, size, client_file, label in photos:
        target = client_dir / names[label]
        items.append(("photo", pid, pid, path, size, client_file, target))
        for cid, _pid, cpath, csize, cfile in companions[pid]:
            items.append(("companion", cid, pid, cpath, csize, cfile, target))
    return client_dir, names, items


def settle(items, legacy, claims, dry):
    """Decide (and with dry=False do) each file's action. Returns (actions, updates)."""
    actions = Counter()
    bytes_ = Counter()
    missing = []
    updates = []  # (kind, id, new client_file)
    # files already in place first, so they keep their names
    order = sorted(items, key=lambda it: not (it[5] and Path(it[5]).parent == it[6] and Path(it[5]).exists()))
    for kind, iid, pid, src, size, client_file, target in order:
        cf = Path(client_file) if client_file else None
        if cf and cf.exists():
            if cf.parent == target:
                claims.claim(cf)
                actions["in place"] += 1
                continue
            dest = claims.free_name(target, cf.name)
            actions["moved to its new event folder"] += 1
            if not dry:
                target.mkdir(parents=True, exist_ok=True)
                os.replace(cf, dest)
                updates.append((kind, iid, str(dest)))
            continue
        name = Path(str(src).replace("\\", "/")).name
        source = Path(src)
        has_source = source.is_file()
        size = size or (source.stat().st_size if has_source else None)

        def ours(p, source=source, has_source=has_source, size=size):
            if has_source and same_file(p, source):
                return True
            try:
                return size is not None and p.stat().st_size == size  # left by an earlier, interrupted run
            except OSError:
                return False

        if has_source:
            how = "hard link" if same_drive(source, CLIENTS_DIR) else "copy"
            dest = claims.free_name(target, name, ours)
            if dest.exists():
                actions["in place"] += 1
                updates.append((kind, iid, str(dest)))
                continue
            actions[how] += 1
            if how == "copy":
                bytes_["copy"] += size or 0
            if not dry:
                target.mkdir(parents=True, exist_ok=True)
                if how == "hard link":
                    try:
                        os.link(source, dest)
                    except OSError:
                        copy_verified(source, dest)
                else:
                    copy_verified(source, dest)
                updates.append((kind, iid, str(dest)))
            continue
        old = legacy.take(name, size)
        if old:
            dest = claims.free_name(target, name, ours)
            actions["taken from the old sorted folder"] += 1
            if not dry:
                target.mkdir(parents=True, exist_ok=True)
                if dest.exists():
                    pass  # an earlier run already put it there
                else:
                    os.replace(old, dest)  # same drive: a rename, no copy
                updates.append((kind, iid, str(dest)))
            continue
        actions["missing"] += 1
        missing.append(str(src))
    return actions, bytes_, missing, updates


def sync_people(cur, client_id, client_dir, dry):
    """People/<Name>/: one hard link per photo of the person (main file only)."""
    cur.execute(
        """SELECT DISTINCT f.person_cluster, pe.name, p.client_file
           FROM faces f JOIN photos p ON p.id = f.photo_id LEFT JOIN people pe ON pe.cluster = f.person_cluster
           WHERE p.client_id = %s AND f.person_cluster IS NOT NULL AND p.client_file IS NOT NULL""",
        (client_id,),
    )
    people_dir = client_dir / "People"
    want = defaultdict(list)  # folder -> [target file]
    for cluster, name, client_file in cur.fetchall():
        if Path(client_file).exists():
            want[safe_name(name) if name else f"Person {cluster}"].append(Path(client_file))
    made = kept = removed = 0
    wanted = set()
    for folder, targets in want.items():
        d = people_dir / folder
        claims = Claims()
        for t in sorted(set(targets)):
            dest = claims.free_name(d, t.name, lambda p, t=t: same_file(p, t))
            wanted.add(str(dest).lower())
            if dest.exists():
                kept += 1
                continue
            made += 1
            if not dry:
                d.mkdir(parents=True, exist_ok=True)
                try:
                    os.link(t, dest)
                except OSError:
                    shutil.copy2(t, dest)  # a drive without hard links
    # links of photos that left the person (moved to Backup, face changed, person renamed)
    if people_dir.is_dir():
        for f in sorted(people_dir.rglob("*")):
            if f.is_file() and str(f).lower() not in wanted:
                if f.stat().st_nlink > 1:  # another link (event folder or Backup) still has the photo
                    removed += 1
                    if not dry:
                        remove_file(f, client_dir)
                else:
                    print(f"  kept (its only copy, not a link): {f}")
        if not dry:
            for d in sorted(people_dir.iterdir()):
                if d.is_dir() and not any(d.iterdir()):
                    d.rmdir()
    return made, kept, removed, {k: len(set(v)) for k, v in want.items()}


def migrate_backups(cur, client_id, client_dir, dry):
    """Files of the old backup folders (duplicates_backup/, ...) -> Clients/<Client>/Backup/<...>/."""
    moved = 0
    for table, (old_dir, sub) in LEGACY_BACKUPS.items():
        cur.execute(f"SELECT id, backup_path FROM {table} WHERE client_id = %s", (client_id,))
        for bid, backup_path in cur.fetchall():
            src = Path(backup_path)
            if not src.is_file() or CLIENTS_DIR in src.parents:
                continue
            dest_dir = client_dir / "Backup" / sub
            claims = Claims()
            dest = claims.free_name(dest_dir, re.sub(r"^\d+_", "", src.name))
            moved += 1
            if not dry:
                dest_dir.mkdir(parents=True, exist_ok=True)
                os.replace(src, dest) if same_drive(src, CLIENTS_DIR) else (copy_verified(src, dest), remove_file(src))
                cur.execute(f"UPDATE {table} SET backup_path = %s WHERE id = %s", (str(dest), bid))
    return moved


def clean_sorted(client_name, client_dir):
    """Remove old sorted/<client>/ files that are now in Clients/: only when a file there with the
    same name and size is the same file (hard link) or has the same SHA-256. Anything else stays."""
    root = LEGACY_SORTED / safe_name(client_name)
    if not root.is_dir():
        return 0, 0
    here = defaultdict(list)  # (name without " (2)", size) -> files in Clients/<client>/
    for f in client_dir.rglob("*"):
        if f.is_file():
            stem, ext = os.path.splitext(f.name)
            here[((re.sub(r" \(\d+\)$", "", stem) + ext).lower(), f.stat().st_size)].append(f)
    hashes = {}

    def digest(path):
        if path not in hashes:
            hashes[path] = sha256(path)
        return hashes[path]

    removed = kept = 0
    for f in sorted(root.rglob("*")):
        if not f.is_file():
            continue
        twins = here.get((re.sub(r"^\d+_", "", f.name).lower(), f.stat().st_size), [])
        if any(same_file(f, t) for t in twins) or any(digest(f) == digest(t) for t in twins):
            remove_file(f, client_dir)
            removed += 1
        else:
            kept += 1
    for d in sorted(root.rglob("*"), key=lambda p: -len(p.parts)):
        if d.is_dir() and not any(d.iterdir()):
            d.rmdir()
    if root.is_dir() and not any(root.iterdir()):
        root.rmdir()
    return removed, kept


def main():
    args = sys.argv[1:]
    client_id = int(args[args.index("--client") + 1]) if "--client" in args else None
    dry = "--plan" in args
    conn = psycopg2.connect(**load_config())
    try:
        with conn, conn.cursor() as cur:
            cur.execute("SELECT id, name, folder FROM clients" + (" WHERE id = %s" if client_id else "") + " ORDER BY id",
                        (client_id,) if client_id else None)
            clients = cur.fetchall()
            if not dry:
                CLIENTS_DIR.mkdir(parents=True, exist_ok=True)
            plans = []
            for cid, name, folder in clients:
                folder = folder_for(cur, cid, name, folder)
                client_dir, names, items = plan_client(cur, cid, name, folder)
                legacy = LegacyIndex(name)
                actions, bytes_, missing, _ = settle(items, legacy, Claims(), dry=True)
                plans.append((cid, name, folder, client_dir, names, items, actions, bytes_, missing))

            need = sum(p[7]["copy"] for p in plans)
            free = shutil.disk_usage(CLIENTS_DIR if CLIENTS_DIR.exists() else CLIENTS_DIR.parent).free
            space = {"copy_bytes": need, "free_bytes": free, "enough": need <= free - SPACE_MARGIN}
            print("SPACE\t" + json.dumps(space))
            for cid, name, folder, _d, _n, items, actions, bytes_, missing in plans:
                print(f"Client {name} (id={cid}) -> Clients/{folder}: {len(items)} files: "
                      + ", ".join(f"{k} {v}" for k, v in sorted(actions.items())))
                if missing:
                    print(f"  missing {len(missing)} (source not found, no old copy), e.g. {missing[0]}")
            print(f"Space: {gb(need)} to copy from other drives, {gb(free)} free on the drive of {CLIENTS_DIR}")
            if dry:
                print("PLAN\t" + json.dumps({str(p[0]): dict(p[6]) for p in plans} | {"space": space}))
                conn.rollback()  # --plan changes nothing (also not the folder names)
                return
            if not space["enough"]:
                print(f"Not enough space: {gb(need)} to copy, {gb(free)} free (2 GB stays free). Nothing was changed.")
                conn.rollback()
                sys.exit(3)

            done = 0
            total = sum(len(p[5]) for p in plans)
            for cid, name, folder, client_dir, names, items, _a, _b, _m in plans:
                for sub in ("People", *[f"Backup/{b}" for b in BACKUP_FOLDERS]):
                    (client_dir / sub).mkdir(parents=True, exist_ok=True)
                actions, _bytes, missing, updates = settle(items, LegacyIndex(name), Claims(), dry=False)
                for kind, iid, dest in updates:
                    table = "photos" if kind == "photo" else "photo_companions"
                    cur.execute(f"UPDATE {table} SET client_file = %s WHERE id = %s", (dest, iid))
                # files of this client that are gone (deleted by hand): forget their place
                cur.execute("SELECT id, client_file FROM photos WHERE client_id = %s AND client_file IS NOT NULL", (cid,))
                for pid, cf in cur.fetchall():
                    if not Path(cf).exists():
                        cur.execute("UPDATE photos SET client_file = NULL WHERE id = %s", (pid,))
                moved_backups = migrate_backups(cur, cid, client_dir, dry=False)
                made, kept, removed, people = sync_people(cur, cid, client_dir, dry=False)
                # event folders left empty (event renamed, photos moved to Backup)
                for d in sorted(client_dir.iterdir()):
                    if d.is_dir() and d.name.lower() not in RESERVED and not any(d.iterdir()):
                        d.rmdir()
                conn.commit()
                done += len(items)
                print(f"  done {done}/{total}")
                print(f"{name}: " + ", ".join(f"{k} {v}" for k, v in sorted(actions.items()))
                      + f"; People: {made} links made, {removed} removed; old backup files moved: {moved_backups}")
                for d in sorted(client_dir.iterdir()):
                    if d.is_dir() and d.name.lower() not in RESERVED:
                        print(f"FOLDER\t{folder}/{d.name}\t{sum(1 for f in d.iterdir() if f.is_file())}")
                for p, n in sorted(people.items()):
                    print(f"FOLDER\t{folder}/People/{p}\t{n}")
                for b in BACKUP_FOLDERS:
                    n = sum(1 for f in (client_dir / "Backup" / b).iterdir() if f.is_file())
                    if n:
                        print(f"FOLDER\t{folder}/Backup/{b}\t{n}")
                if "--clean-sorted" in args:
                    r, k = clean_sorted(name, client_dir)
                    print(f"  old sorted/ folder: {r} files removed (identical copy in Clients/), {k} kept")
    finally:
        conn.close()


if __name__ == "__main__":
    main()
