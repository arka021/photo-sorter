# Photo Sorter

Sorts a client's photo shoot (JPG and DSLR RAW) into folders by **event** and by **person**,
finds **duplicates**, **blurry photos** and **closed eyes**, picks the
**best photo** of each burst, and never changes the originals.

- `ai/` – Python pipeline (EXIF scan, hashes and previews, duplicates, events, CLIP labels, faces, people, blur and eye check, best photos, sorted folders)
- `db/schema.sql` – PostgreSQL tables
- `web/` – web app: **Node.js + Express** API and **React** (Vite) front end
- `previews/`, `sorted/`, `duplicates_backup/`, `review_backup/`, `albums/` – output folders written by the pipeline

## Run it

1. Start the database (Docker Desktop must be running):

   ```
   docker compose up -d
   ```

2. Python pipeline (once):

   ```
   cd ai
   python -m venv venv
   venv\Scripts\activate
   pip install -r requirements.txt
   ```

   Also install [exiftool](https://exiftool.org) and put it on PATH.

3. Web app:

   ```
   cd web
   npm install
   npm run build
   npm start
   ```

   Open http://127.0.0.1:3000 and click **Import folder**: give the client a name, pick the photo folder,
   and every step runs on its own (reading photo details, previews, duplicates, events, labels, faces, people, blur and eyes, best photos).
   Then, on the client's page:

   - **Events / People**: click a photo to see it large and fix its event label in one click; click a person's name to name them.
   - **Duplicates**: for each group, **Confirm** moves the extra copies to `duplicates_backup/` (never deleted), **Keep both** dismisses the group.
   - **Export sorted folder** builds `sorted/<client>/<event>/` and `sorted/<client>/people/<name>/`.

   **Settings** shows the log and can re-run a single step for every client.

   Tip: in Edge or Chrome, use "Install this site as an app" to get Photo Sorter in its own window.

### Review: blurry photos and closed eyes

**Review** (left menu) lists doubtful photos in two tabs, **Blurry** and **Closed eyes**.

- Each client's page has the same **Blurry** tab. Photos listed there are left out of that client's **Events**
  (they are still in the sorted folders); **Keep** brings a photo back.
- **Sliders** set what counts as blurry or closed. The scores are stored, so nothing is scanned again.
- **Keep** marks a wrong result; it moves to **Kept**, where it can be undone.
- **Move to backup** asks first, then moves the original to `review_backup/`. Nothing is deleted. Where each photo
  came from is in the `review_backups` table; to restore one, move the file back by hand, then delete the client and import the folder again.
- **Could not measure** lists photos with a face whose eyes could not be read, often a face seen from the side.
  Side views and laughing faces can also get a wrong score, so look before you move.

`ai/quality_check.py` does the measuring, on a 1600 px copy of each original (faces in group photos are too small
in the 512 px previews). It runs during import. For clients imported earlier, or after running "Finding faces" again,
run **Checking blur and eyes** in Settings. The eye model (4 MB) is downloaded to `ai/models/` on first use.

Export also puts doubtful photos in `sorted/<client>/review - blurry`, `review - closed eyes` and `review - not sure`.
Those use the fixed limits at the top of `ai/organize_photos.py`, not the sliders.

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
**Preview** the pages. **Export folder and PDF** makes `albums/<client>/<album name>/` with numbered copies of the originals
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
Videos are saved in `reels/<client>/` (the chosen song is remembered in a `.json` next to each video).
Each folder page also has a **Make reel** button. `ai/make_reel.py` does the work; ffmpeg comes from the
`imageio-ffmpeg` package (in `requirements.txt`).

**Demo reels**: on the Reels page, **Upload a demo reel** (a sample the customer likes). `ai/analyze_template.py`
finds its shots and the exact moments it cuts, and keeps its sound for the preview (`templates/<id>/`).
**Use this style** makes the customer's reel with their photos: the same number of shots, cut at the same
moments, the same length. Text, stickers and colour filters of the demo are not copied.

**Choose photos** (Make a reel) opens the editor before the video is made: one place per photo, with its time on
screen. **Change** puts another photo of the client there, or a newly uploaded one (`reel-uploads/`); ‹ › move a
photo. The **live preview** plays the reel in the browser at once, with the song, so every change can be checked;
then **Make video**.

**♥ Favorites** (Find music): **♥ Save song** on a demo reel copies its song into `favorites/`; rename or delete it
there, and **Use for reel** with **Put this song into the video**.

The Python scripts take `--client <id>` to work on one client only (the web app's import uses this),
so importing a new client never touches the others.

### Developing the React app

Run these in two terminals inside `web/`, then open http://localhost:5173 (hot reload; `/api` is proxied to port 3000):

```
npm run dev:server
npm run dev:client
```

## Settings (.env in the project root)

| Variable | Default | Used by |
| --- | --- | --- |
| `POSTGRES_HOST` / `POSTGRES_PORT` | `localhost` / `5432` | pipeline, web |
| `POSTGRES_DB` / `POSTGRES_USER` / `POSTGRES_PASSWORD` | `photo_sorter` / `photo` / `change_me` | pipeline, web, docker |
| `WEB_PORT` | `3000` | web |
| `WEB_HOST` | `127.0.0.1` | web (local only on purpose: the app can run scripts and read local files) |
| `PYTHON` | `ai/venv` Python | web, to run pipeline steps |
