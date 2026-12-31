# Photo Sorter

Sorts a client's photo shoot (JPG and DSLR RAW) into folders by **event** and by **person**,
finds **duplicates**, **blurry photos** and **closed eyes**, picks the
**best photo** of each burst, and never changes the originals.

```
photo-sorter/
  Application/          the code (this is what goes to GitHub)
    backend/            Go API: main.go, internal/config (folders, .env), internal/api (routes and handlers)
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
  Data/                 generated files, never in Git: previews, work copies, models, albums,
                        guest selfies and QR codes, database backups (db-backups/)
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
   go build -o photo-sorter.exe .
   .\photo-sorter.exe
   ```

   The server needs [Go](https://go.dev/dl/) 1.27 or newer to build; Node.js is only needed to build the page.
   The database is started from `Application/` (`cd Application`, then `docker compose up -d`).
   Guest selfie app: `cd Application/guest_app`, then `../ai/venv/Scripts/python.exe main.py`.

   **All in one:** once the database container exists, `cd Application`, then `npm start`. It starts the database,
   builds the page and the server, and runs the server and the guest app until Ctrl+C
   (`npm run start:no-guest` leaves the guest app out).

   Open http://127.0.0.1:3000 and click **Import folder**: give the client a name, pick the photo folder,
   and every step runs on its own (reading photo details, previews, duplicates, events, labels, faces, people, blur and eyes, best photos).
   Then, on the client's page:

   - **Events / People**: click a photo to see it large and fix its event label in one click; click a person's name to name them.
   - **Duplicates**: for each group, **Confirm** moves the extra copies to the client's `Backup/Duplicate/` (never deleted), **Keep both** dismisses the group.
   - **Update client folder** brings `Clients/<client>/` up to date (it is also built on import and after every move).

### Client folders

`Clients/<client>/` is built by `ai/client_folders.py` from the database:

- One folder per event that has photos (`Gaye Holud/`, `Wedding/`, ..., `Unsorted/`), RAW files next to their JPG.
- **Review/** holds photos whose sub-folder was unclear: the best sub-folder scored under its limit
  (`sub_min_confidence` in `ai/folder_rules.json`: 0.50, Biday 0.85), so the photo is not put into the closest one.
  Every photo's folder, scores and reason are written to `Data/reports/folders-<client>.csv` after **Sorting into
  folders**: open it in Excel to tune the limits.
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

- Photos are grouped when they look alike **and** were taken at most 5 seconds apart, **or** when a small CLIP picture
  model (ViT-B-32 as ONNX on the CPU, `ai/sim_clip.py`; vectors kept in `photos.sim_embedding`) finds them at least
  `SIMILAR_CLIP` (0.94) alike and they were taken at most `SIMILAR_CLIP_SECONDS` (60) apart. This finds the same shot
  taken again a bit later or zoomed. Compare old and new groups without saving anything:
  `cd Application/ai`, then `venv\Scripts\python.exe group_similar.py --client <id> --compare`
  (numbers, and pictures in `Data/reports/similar-compare-<id>.html`); `--no-clip` groups the old way. Photos without a capture time
  (WhatsApp removes it) are grouped when the pictures are almost the same: `CLIP_SAME` and `CLIP_AND_PHASH`.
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

The Python scripts take `--client <id>` to work on one client only (the web app's import uses this),
so importing a new client never touches the others.

### Guest photos (QR code)

A guest scans the event's QR code, enters name and phone number, agrees to the photo search, takes a selfie (or chooses a
photo from the gallery) and
downloads their own photos: one by one, or the selected ones as a ZIP, original files.

1. **Guest QR** (left menu): **Make QR code** for a client. One client = one event; guests only find photos of that client.
2. Start the guest app and the tunnel (the page shows the commands), then show, print or download the code.
   A quick tunnel gets a new address at every start, so make the printed code after starting it.
3. **Without a tunnel (same Wi-Fi):** set `GUEST_HOST=0.0.0.0` in `Application/.env` and restart. When no tunnel runs,
   the code points to this PC's Wi-Fi address (`http://192.168.x.x:8000`): only phones on the same Wi-Fi get in, and they
   take the selfie with their normal camera. Windows Firewall must allow port 8000 from the local network (once, as admin):
   `netsh advfirewall firewall add rule name="Photo Sorter guest app" dir=in action=allow protocol=TCP localport=8000 remoteip=localsubnet`

- **Search finds a person's side views and small faces too:** a selfie that clearly matches one person also brings
  that person's photos whose face is still fairly alike (`MATCH_PERSON*` settings below). Photos scanned before the
  smallest face size went from 40 to 28 px: `cd Application/ai`, then `venv\Scripts\python.exe scan_faces.py --add-missed`
  and `venv\Scripts\python.exe cluster_faces.py`. It only adds faces: stored faces, people and names stay.
- Every thumbnail and download is checked on the server: a guest only gets photos matched to their own selfie. The
  session is a random key in a cookie and ends after 24 hours; the database only has its hash.
- The selfie itself is never stored. Face measurements and a 240 px face picture are kept until the guest is linked to a
  person, at most 30 days. Name, phone, both consents, their
  time and the matched photos are stored (`guest_visitors`, `guest_matches`).
- Offers are a separate box, off by default: only contact guests with `marketing_consent = true`.
- Limits: 30 selfies per internet address and 5 searches per phone number in 10 minutes, 12 MB per selfie.
- Phone numbers are not verified (no SMS code), and a selfie can be a picture of somebody else.
- RAW photos are given as the original RAW file, which many phones cannot open.

### Guests and people

The guest's face is compared with the people of the event's client (`guest_app/link_guests.py`):

- **Clear match** (80% or more, and 10 points better than the next person): the person gets the guest's name.
- **Unsure** (65% or more), a person you named yourself, a person another guest has, or a phone number used before with
  another face: **Guests** > **Pending review**, where you approve or reject.
- **No match**: only the guest is saved; every import tries again ("Linking guests" in Settings does it too).

Search in **People** by name, phone number (whole or the last 3 or more digits) or "Person 12".
Guests who signed up before version 1.5 have no saved face: **Linking guests** in Settings puts them in the review.

Undo a link on the Guests page or the person's page. **Same person as...** on a person's page merges two people; this
cannot be undone. Phone numbers are only shown in this app, never by the guest app. A selfie can be a picture of somebody
else, so look at automatic names too. Deleting a guest does not remove the data from old database backups.

### PCs with 4 GB of RAM

The import steps run one at a time, each reads small copies (1600 px work copy, 512 px preview), loads its
model once and saves its progress as it goes, so a stopped import goes on with **Resume**. Peak memory per
step, measured with 92 MB, 60-megapixel photos, on a PC without Intel graphics:

| Step | Before | Now (memory saver) |
| --- | --- | --- |
| Sorting into folders (CLIP ViT-L-14) | 3,649 MB (PyTorch) | **1,317 MB** (ONNX Runtime) |
| Sorting again, picture vectors already saved | 349 MB | **42 MB** |
| Picking the best photos (small CLIP) | 478 MB | 440 MB |
| Making previews, faces, blur and eyes | 512, 631, 550 MB | same |
| Face search worker, idle | 511 MB, always | **0**: starts at the first search, stops after 10 minutes |
| Guest app, idle | 533 MB | **63 MB**; 5 MB after 15 minutes without a selfie |

- **Memory saver** (`MEMORY_SAVER` in `.env`: `auto`, `on`, `off`; auto = on with 6 GB of RAM or less): smaller
  batches (4 photos for folders, 8 for picture vectors), face models only while they are used.
- Without Intel graphics, folders use **ONNX Runtime** instead of PyTorch (`ai/sim_clip.py`; `CLIP_DEVICE=torch`
  goes back). Each model is converted once into `Data/models/clip_onnx/` (a minute; the conversion itself needs
  about 5 GB, so on a 4 GB PC copy that folder from a bigger PC, or let Windows use its page file once).
- **Docker Desktop** takes about 1.5 GB by itself (the database inside it only about 100 MB). On a 4 GB PC
  lower it in Docker Desktop → Settings → Resources, or install PostgreSQL 16 for Windows instead and set
  `POSTGRES_HOST`/`POSTGRES_PORT` in `.env`.

### Developing the React app

Run these in two terminals, then open http://localhost:5173 (hot reload; `/api` is proxied to port 3000):

```
cd Application/backend && go run .
cd Application/frontend && npm run dev
```

## Settings (Application/.env)

| Variable | Default | Used by |
| --- | --- | --- |
| `POSTGRES_HOST` / `POSTGRES_PORT` | `localhost` / `5432` | pipeline, web |
| `POSTGRES_DB` / `POSTGRES_USER` / `POSTGRES_PASSWORD` | `photo_sorter` / `photo` / `change_me` | pipeline, web, docker |

Set your own `POSTGRES_PASSWORD` before the first `docker compose up -d` (the database keeps the password it was
created with; to change it later, run `ALTER USER photo WITH PASSWORD '...'` in psql and update `.env`). The database
port listens on 127.0.0.1 only, so use `POSTGRES_HOST=127.0.0.1`.
| `WEB_PORT` | `3000` | web |
| `WEB_HOST` | `127.0.0.1` | web (local only on purpose: the app can run scripts and read local files) |
| `PYTHON` | `Application/ai/venv` Python | web, to run pipeline steps |
| `PHOTO_SORTER_CLIENTS` | `Clients/` next to `Application/` | pipeline, web: where client folders are built |
| `PHOTO_SORTER_DATA` | `Data/` next to `Application/` | pipeline, web, guest app: generated files |
| `STUDIO_NAME` | `Photo Studio` | guest app: shown to guests and on the QR code |
| `GUEST_PORT` | `8000` | guest app, web |
| `GUEST_SESSION_HOURS` | `24` | guest app: how long a guest can open their photos |
| `SELFIE_MAX_MB` | `12` | guest app |
| `LINK_AUTO`, `LINK_GAP`, `LINK_REVIEW` | `0.80`, `0.10`, `0.65` | guest app: limits for linking a guest to a person |
| `GUEST_FACE_DAYS` | `30` | guest app: how long the face of a guest who is not linked is kept |
| `MATCH_THRESHOLD` | `0.72` | guest app: how alike a face must be (higher = stricter) |
| `MATCH_PERSON` | `0.78` | guest app: the selfie is clearly this person (best face this alike) ... |
| `MATCH_PERSON_GAP` | `0.08` | ... and no other person comes this close; then that person's photos are added |
| `MATCH_PERSON_FLOOR` | `0.60` | ... if their face is at least this alike (side views, small faces in groups) |
| `SIMILAR_CLIP`, `SIMILAR_CLIP_SECONDS` | `0.94`, `60` | similar photos: small CLIP likeness and the most seconds apart |
| `SIMILAR_BATCH` | `32` (memory saver `8`) | similar photos: photos per batch for the picture vectors |
| `MEMORY_SAVER` | `auto` | `on` / `off`; auto = on with 6 GB of RAM or less (see "PCs with 4 GB of RAM") |
| `CLASSIFY_BATCH` | `16` (memory saver `4`) | folders: photos looked at a time |
| `CLIP_DEVICE` | `auto` | folders: `auto` (Intel graphics, else ONNX Runtime), `onnx`, `torch` |
| `FACE_IDLE_MINUTES`, `GUEST_FACE_IDLE_MINUTES` | `10`, `15` | memory saver: face models are let go after this long unused |
