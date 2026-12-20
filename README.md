# Photo Sorter

Sorts a client's photo shoot (JPG and DSLR RAW) into folders by **event** and by **person**,
finds **duplicates**, and never changes the originals.

- `ai/` – Python pipeline (EXIF scan, hashes and previews, duplicates, events, CLIP labels, faces, people, sorted folders)
- `db/schema.sql` – PostgreSQL tables
- `web/` – web app: **Node.js + Express** API and **React** (Vite) front end
- `previews/`, `sorted/`, `duplicates_backup/` – output folders written by the pipeline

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
   and every step runs on its own (reading photo details, previews, duplicates, events, labels, faces, people).
   Then, on the client's page:

   - **Events / People**: click a photo to see it large and fix its event label in one click; click a person's name to name them.
   - **Duplicates**: for each group, **Confirm** moves the extra copies to `duplicates_backup/` (never deleted), **Keep both** dismisses the group.
   - **Export sorted folder** builds `sorted/<client>/<event>/` and `sorted/<client>/people/<name>/`.

   **Settings** shows the log and can re-run a single step for every client.

   Tip: in Edge or Chrome, use "Install this site as an app" to get Photo Sorter in its own window.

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
