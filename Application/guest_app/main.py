"""
Guest app: the page a guest opens after scanning the event's QR code.

    GET  /event/<slug>                         the page (static/event.html, same page for every event)
    GET  /api/event/<slug>                     event name and studio name, for the page
    POST /api/event/<slug>/selfie              consent + selfie -> the guest's matching photos
    GET  /api/guest/<token>/photo/<photo_id>   a 512 px preview, only of that guest's matches
    POST /api/guest/<token>/selection          the photos the guest ticked

The selfie is compared with every face the photo sorter already stored (matcher.py) and is
deleted right after it has been measured; its fingerprint is not stored. Guests only ever get
the existing 512 px preview copies, never an original or a file path.
Only these addresses exist: no admin pages, no API docs.
Settings come from the project's .env (loaded by db.py): GUEST_HOST, GUEST_PORT,
STUDIO_NAME and, optionally, SELFIE_MAX_MB (default 25), MATCH_THRESHOLD, MATCH_MAX_PHOTOS.
Any common photo is accepted (JPEG, iPhone HEIC, PNG, WEBP, AVIF, GIF, BMP, TIFF) and turned into
an upright JPEG of at most 1600 px before the face is measured.

Run (from the project folder):
    .\\ai\\venv\\Scripts\\python.exe guest_app\\main.py
then open http://localhost:8000/event/test
"""

import io
import os
import re
import secrets
import threading
from html import escape
from pathlib import Path

from fastapi import Body, FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse, HTMLResponse
from fastapi.staticfiles import StaticFiles
from PIL import Image, ImageOps, UnidentifiedImageError
from pillow_heif import register_heif_opener

import db  # adds ai/ to sys.path and loads .env (same settings as the ai/ scripts)
import faces
import matcher
from psycopg2.extras import execute_values

APP_DIR = Path(__file__).resolve().parent
STATIC_DIR = APP_DIR / "static"
SELFIE_DIR = db.GUEST_DIR / "selfies"  # Data/guest/selfies
PREVIEW_DIR = db.PREVIEW_DIR.resolve()  # the photo sorter's 512 px copies (Data/previews)

GUEST_HOST = os.getenv("GUEST_HOST", "127.0.0.1")
GUEST_PORT = int(os.getenv("GUEST_PORT", "8000"))
STUDIO_NAME = os.getenv("STUDIO_NAME", "Photo Studio")
SELFIE_MAX_MB = float(os.getenv("SELFIE_MAX_MB", "25"))

SLUG_RE = re.compile(r"^[a-z0-9]+(-[a-z0-9]+)*$")  # same rule as the guest_events table
# photo formats a guest may send. Only these readers are tried, so no other file type is ever parsed.
# JPEG also reads MPO (the JPEG many Samsung/Sony phones write); HEIF = iPhone HEIC (pillow-heif).
register_heif_opener()
Image.init()
SELFIE_FORMATS = [f for f in ("JPEG", "PNG", "WEBP", "HEIF", "AVIF", "GIF", "BMP", "TIFF") if f in Image.OPEN]
SELFIE_SIDE = 1600  # same size the face finder works at (ai/face_engine.py WORK_SIZE)
TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{20,64}$")

# docs_url/redoc_url/openapi_url=None: no automatic API pages, guests only see what we build
app = FastAPI(title="Guest photos", docs_url=None, redoc_url=None, openapi_url=None)
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


# ---------- checks ----------

def find_event(slug):
    """The event of this link, or a 404 error with a friendly message."""
    if not SLUG_RE.fullmatch(slug or ""):
        raise HTTPException(404, "This event link is not valid. Please scan the QR code again.")
    event = db.get_event(slug)
    if not event:
        raise HTTPException(404, "We could not find this event. Please scan the QR code again.")
    return event


def read_selfie(upload):
    """
    The selfie as JPEG bytes: any common photo format, turned upright (phone rotation tag),
    transparent parts on white, at most SELFIE_SIDE px. Checks it is a real photo and not too big.
    """
    limit = int(SELFIE_MAX_MB * 1024 * 1024)
    data = upload.file.read(limit + 1)
    if not data:
        raise HTTPException(400, "We did not receive a photo. Please try again.")
    if len(data) > limit:
        raise HTTPException(413, f"The photo is too large (more than {SELFIE_MAX_MB:g} MB). Please choose a smaller one.")
    try:
        with Image.open(io.BytesIO(data), formats=SELFIE_FORMATS) as img:
            img.seek(0)                      # animated GIF/WEBP: the first picture
            img = ImageOps.exif_transpose(img)
            img.thumbnail((SELFIE_SIDE, SELFIE_SIDE))
            if img.mode in ("RGBA", "LA", "PA") or (img.mode == "P" and "transparency" in img.info):
                rgba = img.convert("RGBA")
                img = Image.new("RGB", rgba.size, "white")
                img.paste(rgba, mask=rgba.getchannel("A"))
            else:
                img = img.convert("RGB")
            out = io.BytesIO()
            img.save(out, "JPEG", quality=92)  # a new file: none of the photo's EXIF/GPS is kept
    except Image.DecompressionBombError:
        raise HTTPException(413, "The photo is too large. Please choose a smaller one.")
    except (UnidentifiedImageError, OSError, SyntaxError, ValueError, EOFError):
        raise HTTPException(400, "This file is not a photo we can open. Please choose a JPG, PNG or HEIC photo.")
    return out.getvalue()


def message_page(status, message):
    """A small mobile-friendly page for errors on /event/<slug>."""
    return HTMLResponse(
        "<!doctype html><html lang='en'><head><meta charset='utf-8'>"
        "<meta name='viewport' content='width=device-width, initial-scale=1'>"
        f"<title>{escape(STUDIO_NAME)}</title></head>"
        "<body style='font-family:system-ui,sans-serif;padding:24px;line-height:1.5'>"
        f"<h2>{escape(STUDIO_NAME)}</h2><p>{escape(message)}</p></body></html>",
        status_code=status,
    )


# ---------- pages and API ----------

@app.get("/event/{slug}")
def event_page(slug: str):
    try:
        find_event(slug)
    except HTTPException as e:
        return message_page(e.status_code, e.detail)
    page = STATIC_DIR / "event.html"
    if not page.is_file():
        return message_page(503, "The guest page is not ready yet (static/event.html is missing).")
    return FileResponse(page, headers={"Cache-Control": "no-cache"})


@app.get("/api/event/{slug}")
def event_info(slug: str):
    event = find_event(slug)
    return {"event": event["name"], "studio": STUDIO_NAME}


@app.post("/api/event/{slug}/selfie")
def receive_selfie(
    slug: str,
    consent: str = Form(...),
    selfie: UploadFile = File(...),
):
    """Guests only scan the QR code and take a selfie: no name or phone number is asked."""
    event = find_event(slug)
    if consent.strip().lower() not in ("true", "on", "yes", "1"):
        raise HTTPException(400, "Please tick the consent box first.")

    data = read_selfie(selfie)
    SELFIE_DIR.mkdir(parents=True, exist_ok=True)
    path = SELFIE_DIR / (secrets.token_hex(16) + ".jpg")  # random: no guest name in it, impossible to guess
    path.write_bytes(data)
    try:
        embedding = faces.selfie_embedding(path)
    except faces.NoFaceError as e:
        raise HTTPException(422, str(e))
    finally:
        path.unlink(missing_ok=True)  # the selfie is gone as soon as it is measured, also on errors

    found = matcher.find_photos(embedding)  # [(photo_id, similarity)], best first
    token = secrets.token_urlsafe(24)
    with db.get_conn() as conn, conn.cursor() as cur:
        cur.execute(
            "INSERT INTO guest_visitors (event_id, consent_given, access_token) VALUES (%s, TRUE, %s) RETURNING id",
            (event["id"], token),
        )
        guest_id = cur.fetchone()[0]
        if found:
            execute_values(cur, "INSERT INTO guest_matches (guest_id, photo_id, similarity) VALUES %s",
                           [(guest_id, pid, round(sim, 4)) for pid, sim in found])
    return {
        "token": token,
        "photos": [{"id": pid, "url": f"/api/guest/{token}/photo/{pid}"} for pid, _ in found],
    }


def guest_of(token):
    """The guest with this access key, or 404."""
    if not TOKEN_RE.fullmatch(token or ""):
        raise HTTPException(404, "Not found")
    guest = db.fetch_one("SELECT id FROM guest_visitors WHERE access_token = %s", (token,))
    if not guest:
        raise HTTPException(404, "Not found")
    return guest


@app.get("/api/guest/{token}/photo/{photo_id}")
def guest_photo(token: str, photo_id: int):
    """A matched photo's 512 px preview. Only photos that matched THIS guest; never the original."""
    guest = guest_of(token)
    row = db.fetch_one(
        "SELECT p.preview_path FROM guest_matches m JOIN photos p ON p.id = m.photo_id "
        "WHERE m.guest_id = %s AND m.photo_id = %s",
        (guest["id"], photo_id),
    )
    preview = Path(row["preview_path"]).resolve() if row and row["preview_path"] else None
    if not preview or preview.parent != PREVIEW_DIR or not preview.is_file():
        raise HTTPException(404, "Not found")
    return FileResponse(preview, media_type="image/jpeg", headers={"Cache-Control": "private, max-age=3600"})


@app.post("/api/guest/{token}/selection")
def save_selection(token: str, photo_ids: list[int] = Body(..., embed=True)):
    """Save which matched photos the guest ticked (the others are unticked)."""
    guest = guest_of(token)
    with db.get_conn() as conn, conn.cursor() as cur:
        cur.execute(
            "UPDATE guest_matches SET selected = (photo_id = ANY(%s)) WHERE guest_id = %s",
            (photo_ids, guest["id"]),
        )
        cur.execute("SELECT count(*) FROM guest_matches WHERE guest_id = %s AND selected", (guest["id"],))
        selected = cur.fetchone()[0]
    return {"ok": True, "selected": selected}


if __name__ == "__main__":
    import uvicorn

    # load the face models in the background now, so the first guest does not wait for them
    threading.Thread(target=faces.warm_up, daemon=True).start()
    print(f"Guest app: http://localhost:{GUEST_PORT}/event/test   (Ctrl+C to stop)")
    uvicorn.run(app, host=GUEST_HOST, port=GUEST_PORT)
