# Changelog

Versions follow [Semantic Versioning](https://semver.org).

## [1.6.0] - 2026-12-31

Better selfie search, similar photos and folders; runs on 4 GB PCs; backups, phone login, WhatsApp, and review tools.

### Guest photos
- A selfie that clearly matches one person also finds that person's side views and small faces in groups. Faces from
  28 px can be added to photos scanned before (`scan_faces.py --add-missed`). In tests: 48% -> 85% of a guest's photos.
- The QR code works on the same Wi-Fi when no tunnel runs (`GUEST_HOST=0.0.0.0`).
- **Share on WhatsApp** (selected photos, 1600 px, via the phone's share sheet over https) and **Tell friends on
  WhatsApp** (the event's address).
- `GUEST_PUBLIC_URL`: a permanent Cloudflare tunnel's fixed address for every QR code (template in `tunnel/`).
- The face models run in their own process (`ai/face_worker.py`); the guest app stays at about 60 MB. The selfie is
  still never written to disk.

### Sorting
- Similar photos: a small CLIP model also groups the same picture taken up to a minute apart (`--compare` report).
- Folders: a photo whose sub-folder is unclear goes to **review** instead of the closest sub-folder (`biday` needs 85%).
  Every photo's scores are written to `Data/reports/folders-<client>.csv` and kept in the database.
- **Check folders** tab: the photos sorting was unsure about, with the model's two best guesses as one-click buttons.
- **Suggest folder limits** (`tune_folders.py`): learns from the photos you moved and suggests limits. Changes nothing.
- Running events, folders or people alone also updates the client folder.

### People
- **Pairs that may be the same person** on the People tab: Same person (merge) or Not the same (hidden for good).

### Running it
- `npm start` in `Application/` runs everything; it opens Docker Desktop when it is closed, and skips Docker when a
  PostgreSQL without Docker answers (`database/setup_local_postgres.ps1`).
- **Automatic database backups**: before every import and once a day, the newest 7 kept (`backup_db.py`).
- **Login for other devices**: with `WEB_HOST=0.0.0.0` and `WEB_PASSWORD`, a phone on the same Wi-Fi logs in; without
  a password other devices are refused. This PC needs no login.
- **4 GB PCs**: memory saver (`MEMORY_SAVER`), folders with ONNX Runtime instead of PyTorch (3.6 GB -> 1.3 GB),
  face models only while used. `models_pack.py` takes the converted models to another PC.
- The database port listens on 127.0.0.1 only.
- Tests: `go test ./...` and `python -m unittest discover -s tests` in `ai/`.

### Upgrading
- The app adds the new columns and tables by itself. To add the small faces to photos scanned before:
  `scan_faces.py --add-missed`, then `cluster_faces.py`. Run **Sorting into folders** once to keep every photo's scores.

## [1.5.0] - 2026-12-28

Guests are linked to the people in the photos, with a review page. Search in People.

### Guests in the People section
- A guest's selfie is compared with the people of that event. A clear match gives the person the guest's name; an
  unsure one waits on the new **Guests** page, with both faces side by side, to approve or reject.
- A name typed in the app is never overwritten. A second guest for the same person goes to the review.
- Guests without a match are tried again at every import.
- **Undo link**, **Same person as...** (merge two people) and deleting a guest's data.
- People shows the phone number of a linked guest, and has a **search box**: name, phone number (whole or the last 3 or
  more digits) or "Person 12". The page also shows new names by itself.
- Guests who signed up before this version wait in the review with the person who is in most of their photos.
- People keep their number, name and guest when faces are grouped or scanned again (before, names were lost).
- One guest per phone number and event: signing up again updates the guest.
- Until a guest is linked, face measurements and a small face picture are kept, at most 30 days. The consent text says so.

## [1.4.0] - 2026-12-28

Guest photos by QR code: selfie or gallery photo, own photos only, ZIP download. Better similar photos.

### Guest photos
- Guests enter name and phone number, agree to the photo search (offers are a separate, optional box), and download
  their photos: one, or the selected ones as a ZIP, original files.
- A selfie is only compared with photos of the event's client, and every match is shown (no 300 photo limit).
- Every thumbnail and download is checked on the server. Sessions end after 24 hours; the selfie is never written to disk.
- **Make QR code** for a client on the Guest QR page. The app sets up the guest tables by itself.
- Besides taking a selfie, a guest can choose a photo of themselves from the phone's gallery.
- More photos per guest: match limit 0.80 -> 0.72, and faces from 28 px are found (was 40). For photos imported
  before: `python scan_faces.py --redo`, then `cluster_faces.py`, `quality_check.py` and `client_folders.py`.

### Sorting
- Similar photos without a capture time (WhatsApp removes it) are found: the same scene shot again is one group.
  Before, only near-identical copies were. For photos imported before: run **Picking the best photos** in Settings.
- A photo of another kind between wedding photos goes to `marriage/others`, unless both its own scores and
  the photos around it point to the same sub-folder. Before, its own scores alone could put it in `biday`.

## [1.3.0] - 2026-12-28

Backend in Go, faster sorting on Intel graphics, Reels and Infinite Zoom removed.

### Backend rewritten in Go
- `Application/backend/` is now a Go program (`main.go`, `internal/config`, `internal/api`) instead of Node.js +
  Express. The API addresses, answers, `.env` settings, database and Python scripts stay the same.
- New run commands: `cd Application/backend`, `go build -o photo-sorter.exe .`, then `.\photo-sorter.exe`.
- Fixed: a photo could stay in its event folder and be in `Backup/` too, when the client folder was being updated
  during the move; Restore then refused it. Moves and folder updates now wait for each other.

### Faster "Sorting into folders"
- The same CLIP model now runs on Intel graphics when there is one (`ai/fast_clip.py`, OpenVINO): 138 photos in
  88 s instead of 283 s on an i3-1005G1. The first run converts the model once into `Data/models/clip/` (1.2 GB).
  Without Intel graphics, or with `CLIP_DEVICE=torch` in `.env`, PyTorch is used as before.
- After an update: `pip install -r requirements.txt` in the venv (new package: `openvino`).

### Guest QR page
- The commands to start the guest app and the tunnel show the right folder of this PC.

### Removed: Reels and Infinite Zoom
- The Reels and Infinite Zoom pages, the Make reel button, demo reels, favorite songs, and the music settings
  (Jamendo key), with their API addresses and Python scripts. `imageio-ffmpeg` is no longer needed.

## [1.2.0] - 2026-12-26

New folder layout (code, client photos and generated files apart), client folders that replace `sorted/` and
the backup folders, and the Similar tab with Backup and Restore.

### Breaking: new folder layout and run commands
- The code is in `Application/` (backend, frontend, ai, guest_app, database, docker-compose.yml, .env). Client
  photos are in `Clients/`, generated files in `Data/` (previews, work copies, models, reels, albums, templates,
  favorites, guest selfies and QR codes, database backups). `Clients/` and `Data/` are never in Git.
  Stored preview and work paths were rewritten, so nothing has to be made again.
- Run commands: database `cd Application` then `docker compose up -d`; app `cd Application/frontend`,
  `npm run build`, then `cd ../backend`, `npm start`; guest app `cd Application/guest_app`, then
  `../ai/venv/Scripts/python.exe main.py`. `.env` moved to `Application/.env`.
- The backend is split MVC style (`config/`, `models/`, `controllers/`, `routes/`, `services/`, a short
  `server.js`); `web/package.json` became `Application/backend/package.json` and `Application/frontend/package.json`.
  Every route, API answer and page stays the same.

### Client folders (replace sorted/, duplicates_backup/, review_backup/ and backup/)
- `Clients/<client>/` has one folder per event that has photos (`Gaye Holud/`, `Wedding/`, ..., `Unsorted/`),
  `People/<name>/` and `Backup/Similar`, `Backup/Duplicate`, `Backup/Blur`. It is built on import and kept up to
  date after every move, rename and restore (`ai/client_folders.py`).
- Photos on the same drive are hard links and `People/` is all hard links, so they take no extra space. Photos from
  another drive are copies checked with SHA-256, after a free-space check: with too little space nothing changes.
  Source folders and memory cards are only read, never moved or deleted.
- A photo is either in its event folder or in `Backup/`, never both; **Restore** moves it back to its event folder.
  Read-only files from a camera card are handled.
- Same client names get `Name (2)/`, same file names get `name (2).jpg`, so nothing is overwritten.
- Existing clients were moved over without losing manual choices. Old `sorted/` copies were removed only where
  an identical file (same file or same SHA-256) is in `Clients/`.
- "Export sorted folder" is now **Update client folder**; the Sorted folders page is **Client folders**.
- Settings > "Move all duplicates to backup" with Apply uses the same move as the Duplicates tab (with Restore);
  `remove_duplicates.py` only lists the groups. `organize_photos.py` was removed.

### Similar tab
- Photos stay in capture-time order; choosing the best photo only moves the "Best photo" badge, and the page keeps
  its scroll position. The top area (counts and buttons) stays visible while scrolling.
- **More than one best photo per group:** "+ Also best", "Not best", "Make best" and "Use score instead".
- **Counts:** similar groups, photos in them, photos with nothing similar, total photos and best photos selected.
  The app's own suggestion shows as **Suggested** and counts only after **Accept**.
- **Select all best photos** shows only the best photos (with **Show all**) and **Add to Best Photos group**.
- **Keep all best photos** moves every other photo of the groups to Backup > Similar after one confirmation, so
  photos in groups − best photos = photos moved. The confirm box shows that sum, the people who would have no photo
  left (with **View these photos first**) and every file that cannot be moved, with its name, reason and full path.
  A summary afterwards lists moved and not moved files. The earlier "only photo of a person" rule is removed.

### Backup and Restore
- **Backup** tab with three folders, **Similar**, **Duplicates** and **Blurry / eyes**, each with **Restore**:
  the photo comes back with the same id, faces (same person number and name), folder, similar group, album places
  and guest matches. Photos moved before this version have no snapshot and show "No Restore".
- A person whose photos have **all** moved to Backup is hidden from People, the People count, face search and the
  client folder; with other photos left they stay with a lower count. Names are kept, so Restore brings the
  person back unchanged.

### Fixed
- Album export works again, RAW files included (`export_album.py` imported a helper that no longer existed).

## [1.1.2] - 2026-12-26

### Changed

- **Folders are named by what is in each photo**, not one label per time-based event. Each photo gets a main type
  first, then a sub-folder: `marriage/gaye holud`, `marriage/wedding`, `marriage/tattwa`, `travel/river`,
  `travel/road side`, ... or a one-level folder such as `birthday`, `stage show`, `family`. Photos the model is not
  sure about go into **unsorted**. Marriage is only used with clear evidence (`ai/classify_events.py`).
- Folder names, the prompts that describe them, the model and every confidence limit are in one editable file,
  **`ai/folder_rules.json`**.
- Photos taken close together help each other, but never pull in a photo that looks different. Guests, food and
  portraits at a birthday or wedding join that event's folder.
- The CLIP model is now **ViT-L-14** (1.7 GB, offline, about 1 photo per second on a CPU the first time). Its picture
  vectors are stored, so sorting again after editing the rules takes seconds. ViT-B-32 can be chosen in the rules
  file.
- Two-level folders in the database (`events.label` = `main/sub`), the web app (grouped under their main folder)
  and the sorted folder export (`sorted/<client>/marriage/wedding/`).
- Photos moved by hand and folders renamed by hand are kept when sorting again (`photos.folder_manual`,
  `events.label_manual`). The photo viewer shows what the app chose and how sure it was.
- The same folder on different days gets one folder per day only for days with 10 or more of its photos.

### Added

- **Select all best photos**: on the Similar tab (then add them to the Best Photos group or move them to a folder),
  and in the Albums tab's **Add photos** picker.

## [1.1.1] - 2026-12-26

Built on 1.0.0. The automatic photo editing of 1.0.1 (branch `release/v1.0.1`) is not in this version.

### Added

- **Review page** and a **Blurry** tab on the client page: finds blurry photos and closed eyes, with sliders for the
  limits, a **Keep** button for wrong results, and **Move to backup** after a confirmation (`ai/quality_check.py`).
- **Similar** tab: groups burst shots and marks the best photo, with **Make best** and a **Best photos** view
  (`ai/group_similar.py`).
- **Albums** tab: a Best Photos group, and albums with a name, order, cover and preview, exported as numbered copies
  and a PDF (`ai/export_album.py`).
- `review - blurry`, `review - closed eyes` and `review - not sure` folders in the sorted folders.
- Two import steps: "Checking blur and eyes" and "Picking the best photos".
- New Python packages: `opencv-contrib-python` and `mediapipe`.

### Changed

- Blurry photos are no longer shown in a client's events; they are in the Blurry tab.
- The web app runs `db/schema.sql` when it first uses the database, so older databases get the new columns and tables.
- `.gitignore` also covers albums, edited photos, review backups, AI models, key files and all photo files.

## [1.0.1] - 2026-12-24

Released from the branch `release/v1.0.1`: automatic photo editing (`ai/auto_edit.py`).

## [1.0.0] - 2026-12-20

First upload.
