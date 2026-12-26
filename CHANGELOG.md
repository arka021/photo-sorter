# Changelog

Versions follow [Semantic Versioning](https://semver.org).

## [Unreleased] - New folder layout and client folders

### Folder layout
- The code is in `Application/` (backend, frontend, ai, guest_app, database, docker-compose.yml, .env); generated
  files are in `Data/` (previews, work copies, models, reels, albums, templates, favorites, guest selfies and QR
  codes, database backups). Stored preview and work paths were rewritten, so nothing has to be made again.
- The backend is split MVC style: `config/`, `models/`, `controllers/`, `routes/`, `services/`, and a short `server.js`.
  Every route, answer and page stays the same.
- Run commands: `cd Application/backend && npm start` (build first with `cd Application/frontend && npm run build`);
  database: `cd Application && docker compose up -d`.

### Client folders (replace sorted/ and the backup folders)
- `Clients/<client>/` has one folder per event with photos, `People/<name>/` (hard links) and `Backup/Similar`,
  `Backup/Duplicate`, `Backup/Blur`. It is built on import and kept up to date after every move, rename and
  restore. Same-drive photos are hard links; photos from another drive are SHA-256-checked copies, after a free
  space check. Source folders and memory cards are only read.
- Moving to backup (Similar, Duplicates, Review) moves the file from its event folder into `Backup/`; Restore moves
  it back. Read-only files from a camera card are handled.
- Same client names get `Name (2)/`, same file names get `name (2).jpg`, so nothing is overwritten.
- Existing clients were moved over without losing manual choices; the old `sorted/` copies were removed only where
  an identical file (same file or same SHA-256) is in `Clients/`.
- "Export sorted folder" is now **Update client folder**, the Sorted folders page is **Client folders**.
- Settings > "Move all duplicates to backup" with Apply now uses the same move as the Duplicates tab (with Restore);
  `remove_duplicates.py` only lists the groups. `organize_photos.py` was removed.
- Album export works again for RAW files (export_album.py imported a helper that no longer existed).

## Similar tab and Backup

### People and backups
- A person whose photos have **all** moved to a backup (Similar, Duplicates or Blurry / eyes) is hidden from
  People, the People count, face search and the sorted folder. A person with other photos left stays, with a
  lower photo count. Their number and name are kept: cleanups no longer delete the name, and regrouping faces
  (cluster_faces.py) starts new numbers after theirs, so **Restore** brings the person back unchanged.
- Duplicates and Review moves now keep a snapshot of the photo (row, faces, album places, ...) like Backup >
  Similar, and keep its preview. The **Backup** tab has three folders (Similar, Duplicates, Blurry / eyes), each
  with Restore. Photos moved before this version have no snapshot and show "No Restore".
- After any move, the photo's links in sorted/<client>/ are removed and empty folders (people/<name>) deleted;
  Restore puts the links back.

### Changed

- **Similar tab:** photos stay in capture-time order. Choosing the best photo only moves the "Best photo" badge;
  no photo or group changes place and the page keeps its scroll position.
- **More than one best photo per group:** "+ Also best" adds a photo to the group's best photos, "Not best" takes
  one out (a group always keeps one), "Make best" makes a photo the only best one, "Use score instead" forgets the
  choices. All best photos are kept by "Move the rest to Backup" and collected into the Best Photos group.
- **Select all best photos** now shows only the best photos of each group (the others are hidden), with
  **Show all** to bring them back and **Add to Best Photos group**.

### Added

- **Counts on the Similar tab:** similar groups, photos in them and best photos selected, updated at once; each
  group shows its photo count and whether a best photo is selected. The app's own suggestion is shown as
  **Suggested** and counts only after **Accept** (or **Select all best photos**, which accepts every suggestion).
- **Keep all best photos** (enabled once every group has a selected best photo, else it shows how many groups are
  left) moves **every** other photo of the groups to Backup > Similar after one confirmation, so
  photos in groups − best photos = photos moved = the Backup > Similar count. The confirm box shows that sum,
  how many people will have no photo left (with **View these photos first**), and which files cannot be moved
  now and why (drive not connected, folder missing). After the move a summary lists planned / moved / not moved,
  each file that stayed in place with its reason (e.g. open in another program), and the new Backup count.
  The earlier rule that kept "the only photo of a person in a group" is removed.
- (replaced by Keep all best photos) Move the rest to Backup on the Similar tab: after confirming the count, every photo that is not the best of
  its group is moved (never deleted) to `backup/similar/`, RAW companions with it.
- **Backup tab** with a **Similar** folder, group by group, and **Restore**: the file goes back to its original
  path and the photo comes back into the app with the same id, faces, folder, similar group, album places and
  guest matches (all kept in `similar_backups`).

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
