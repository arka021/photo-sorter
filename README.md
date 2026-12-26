# Photo Sorter

Sorts a client's photo shoot (JPG and DSLR RAW) into folders by **event** and by **person**,
finds **duplicates**, **blurry photos** and **closed eyes**, picks the
**best photo** of each burst, and never changes the originals.

```
photo-sorter/
  Application/          the code (this is what goes to GitHub)
    backend/            Node.js + Express API: config, models, controllers, routes, services, server.js
    frontend/           React (Vite): src/pages, src/components, src/api.js
    ai/                 Python pipeline (EXIF, previews, duplicates, events, labels, faces, people, blur and eyes,
                        best photos, client folders)
    guest_app/          guest selfie app (FastAPI, port 8000)
    database/schema.sql PostgreSQL tables
    docker-compose.yml, .env
  Clients/              one folder per client: photos only, never in Git
    Dolon/
      Biday/, Gaye Holud/, Wedding/, Unsorted/, ...   one folder per event that has photos
      People/<name>/                                   hard links: no extra space
      Backup/Similar/, Backup/Duplicate/, Backup/Blur/
  Data/                 generated files, never in Git: previews, work copies, models, reels, albums,
                        templates, favorites, guest selfies and QR codes, database backups (db-backups/)
```

The original photos (the folder you import, a memory card on D:, ...) are only read, never moved or deleted.

## Run it

1. Start the database (Docker Desktop must be running):

   ```
   docker compose up -d
   ```

2. Python pipeline (once):

   ```
   cd Application/ai
   python -m venv venv
   venv\Scripts\activate
   pip install -r requirements.txt
   ```

   Also install [exiftool](https://exiftool.org) and put it on PATH.

3. Web app:

   ```
   cd Application/frontend
   npm install
   npm run build
   cd ../backend
   npm install
   npm start
   ```

   The database is started from `Application/` (`cd Application`, then `docker compose up -d`).
   Guest selfie app: `cd Application/guest_app`, then `../ai/venv/Scripts/python.exe main.py`.

   Open http://127.0.0.1:3000 and click **Import folder**: give the client a name, pick the photo folder,
   and every step runs on its own (reading photo details, previews, duplicates, events, labels, faces, people, blur and eyes, best photos).
   Then, on the client's page:

   - **Events / People**: click a photo to see it large and fix its event label in one click; click a person's name to name them.
   - **Duplicates**: for each group, **Confirm** moves the extra copies to the client's `Backup/Duplicate/` (never deleted), **Keep both** dismisses the group.
   - **Update client folder** brings `Clients/<client>/` up to date (it is also built on import and after every move).

### Client folders

`Clients/<client>/` is built by `ai/client_folders.py` from the database:

- One folder per event that has photos (`Gaye Holud/`, `Wedding/`, ..., `Unsorted/`), RAW files next to their JPG.
- Photos on the same drive as `Clients/` are **hard links** (no extra space); photos from another drive (D:, a card)
  are **copies checked with SHA-256**. The space needed is checked first; with too little free space nothing changes.
- `People/<name>/` holds hard links to the person's photos. Renaming a person renames the folder.
- A photo is either in its event folder or in `Backup/` (Similar, Duplicate, Blur), never both.
  **Restore** on the Backup tab moves it back to its event folder.
- Two clients with the same name get `Name/` and `Name (2)/`; two files with the same name get `name (2).jpg`.
- Deleting a client in the app keeps its folder in `Clients/`.
- If a source drive is not connected, those photos are listed as missing and are added the next time it is.

   **Settings** shows the log and can re-run a single step for every client.

   Tip: in Edge or Chrome, use "Install this site as an app" to get Photo Sorter in its own window.

### Review: blurry photos and closed eyes

**Review** (left menu) lists doubtful photos in two tabs, **Blurry** and **Closed eyes**.

- Each client's page has the same **Blurry** tab. Photos listed there are left out of that client's **Events**
  (they are still in the client folder); **Keep** brings a photo back.
- **Sliders** set what counts as blurry or closed. The scores are stored, so nothing is scanned again.
- **Keep** marks a wrong result; it moves to **Kept**, where it can be undone.
- **Move to backup** asks first, then moves the photo from its event folder to the client's `Backup/Blur/`. Nothing is
  deleted, and the original is not touched. **Restore** on the Backup tab puts it back.
- **Could not measure** lists photos with a face whose eyes could not be read, often a face seen from the side.
  Side views and laughing faces can also get a wrong score, so look before you move.

`ai/quality_check.py` does the measuring, on a 1600 px copy of each original (faces in group photos are too small
in the 512 px previews). It runs during import. For clients imported earlier, or after running "Finding faces" again,
run **Checking blur and eyes** in Settings. The eye model (4 MB) is downloaded to `Data/models/` on first use.

### Similar photos and the best one

The **Similar** tab on a client's page groups burst shots and marks one **Best photo** in each group.

- Photos are grouped when they look alike **and** were taken at most 5 seconds apart. Photos without a capture time
  are only grouped if they are in the same duplicate group.
- The score (0 to 100) compares photos inside one group: sharpness 60 (on faces if there are any), open eyes 25,
  exposure 15.
- **Make best** picks another photo. Your choice is kept when the photos are grouped again; **Use score instead** drops it.
- **Best photos** shows the best of each group plus every photo with nothing similar (blurry ones too).

Nothing is moved or deleted here. `ai/group_similar.py` does the work during import. For clients imported earlier, run
**Checking blur and eyes** and then **Picking the best photos** in Settings. If bursts are split up or mixed, change
`SIMILAR` and `BURST_SECONDS` at the top of that file and run the step again.

### Albums

On a client's page, **Create Best Photos group** collects the best photo of each similar group, plus single photos that
are sharp and have open eyes (with the limits of the Review sliders). If the eyes of a face could not be measured, add
the photo by hand. **Add photos** and **Remove** change the group; **Collect again** keeps those choices.

**Create album** starts from that group: enter a name, drag photos or use the arrows for the order, **Set cover**, and
**Preview** the pages. **Export folder and PDF** makes `Data/albums/<client>/<album name>/` with numbered copies of the originals
(`001_...`) and a PDF (A4 landscape, cover first, one photo per page). `ai/export_album.py` does the export.

- Groups and albums are saved in the database, so they can be edited later. The originals are only copied.
- Exporting again replaces the earlier copies. Files you added stay, and a copy you changed is kept as `... (edited)`.
- After renaming an album, the folder with the old name stays until you delete it yourself.
- Deleting a client deletes its albums in the app, but not the exported folders.
- Indian scripts in the PDF title can look wrong (letters are not joined); English names are fine.

### Reels

**Reels** (left menu) makes a vertical 1080×1920 video from one folder (or one person). No music is kept on this PC;
the song list comes from the internet:

- **Trending songs**: Apple Music's most-played chart (India by default, other countries too) and search for any song.
- **Royalty-free**: Creative Commons music via Openverse (no key needed), or Jamendo directly with a free
  Client ID in Settings → Music for reels (adds "popular this week").

Listen, **★ Shortlist** songs and **Copy list for customer** to send the list. Pick a client, a folder, a length
(15–60 s) and **Use for reel** on a song, then **Make reel**. The reel opens in a **preview** where the song plays
along with the video. **The downloaded video has no sound**: add the song in Instagram when posting (steps shown).
Videos are saved in `Data/reels/<client>/` (the chosen song is remembered in a `.json` next to each video).
Each folder page also has a **Make reel** button. `ai/make_reel.py` does the work; ffmpeg comes from the
`imageio-ffmpeg` package (in `requirements.txt`).

**Demo reels**: on the Reels page, **Upload a demo reel** (a sample the customer likes). `ai/analyze_template.py`
finds its shots and the exact moments it cuts, and keeps its sound for the preview (`Data/templates/<id>/`).
**Use this style** makes the customer's reel with their photos: the same number of shots, cut at the same
moments, the same length. Text, stickers and colour filters of the demo are not copied.

**Choose photos** (Make a reel) opens the editor before the video is made: one place per photo, with its time on
screen. **Change** puts another photo of the client there, or a newly uploaded one (`Data/reel-uploads/`); ‹ › move a
photo. The **live preview** plays the reel in the browser at once, with the song, so every change can be checked;
then **Make video**.

**♥ Favorites** (Find music): **♥ Save song** on a demo reel copies its song into `Data/favorites/`; rename or delete it
there, and **Use for reel** with **Put this song into the video**.

The Python scripts take `--client <id>` to work on one client only (the web app's import uses this),
so importing a new client never touches the others.

### Developing the React app

Run these in two terminals, then open http://localhost:5173 (hot reload; `/api` is proxied to port 3000):

```
cd Application/backend && npm run dev
cd Application/frontend && npm run dev
```

## Settings (Application/.env)

| Variable | Default | Used by |
| --- | --- | --- |
| `POSTGRES_HOST` / `POSTGRES_PORT` | `localhost` / `5432` | pipeline, web |
| `POSTGRES_DB` / `POSTGRES_USER` / `POSTGRES_PASSWORD` | `photo_sorter` / `photo` / `change_me` | pipeline, web, docker |
| `WEB_PORT` | `3000` | web |
| `WEB_HOST` | `127.0.0.1` | web (local only on purpose: the app can run scripts and read local files) |
| `PYTHON` | `Application/ai/venv` Python | web, to run pipeline steps |
| `PHOTO_SORTER_CLIENTS` | `Clients/` next to `Application/` | pipeline, web: where client folders are built |
| `PHOTO_SORTER_DATA` | `Data/` next to `Application/` | pipeline, web, guest app: generated files |
