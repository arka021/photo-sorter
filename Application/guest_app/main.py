"""
Guest app: the page a guest opens after scanning the event's QR code.

    GET  /event/<slug>                              the page (static/event.html, same for every event)
    GET  /api/event/<slug>                          event name and studio name, for the page
    POST /api/event/<slug>/selfie                   name, phone, consent, selfie -> starts a session
    GET  /api/event/<slug>/photos                   the guest's matched photos (their numbers)
    GET  /api/event/<slug>/photos/<id>/thumb        a 512 px preview
    GET  /api/event/<slug>/photos/<id>/download     the original file
    POST /api/event/<slug>/selection                save the ticked photos -> how many, how big
    GET  /api/event/<slug>/download.zip             the ticked photos, original files, as one ZIP
    POST /api/event/<slug>/end                      end the session (shared phone)

Every address below /photos, /selection and /download.zip checks the session AND that the photo
is one of this guest's matches (security.guest_of and my_photos below). No file path is ever sent.
The selfie is only held in memory while its face is measured. The fingerprint and a small picture of
the face are kept until the guest is linked to a person (link_guests.py), at most GUEST_FACE_DAYS.
Nothing about people, names or phone numbers is ever sent to a guest. Original photos are only read.

Only these addresses exist: no admin pages, no API docs.
Settings (Application/.env, loaded by db.py): GUEST_HOST, GUEST_PORT, STUDIO_NAME and, optionally,
SELFIE_MAX_MB (12), GUEST_SESSION_HOURS (24), MATCH_THRESHOLD, and those of link_guests.py.
Any common photo is accepted (JPEG, iPhone HEIC, PNG, WEBP, AVIF, GIF, BMP, TIFF).

Run (from Application/guest_app):
    ..\\ai\\venv\\Scripts\\python.exe main.py
then open http://localhost:8000/event/test
"""

import io
import logging
import os
import re
import threading
import zipfile
from html import escape
from pathlib import Path

from fastapi import Body, FastAPI, File, Form, HTTPException, Request, Response, UploadFile
from fastapi.responses import FileResponse, HTMLResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from PIL import Image, ImageOps, UnidentifiedImageError
from pillow_heif import register_heif_opener
from psycopg2.extras import execute_values
from starlette.formparsers import MultiPartParser

import db  # adds ai/ to sys.path and loads .env (same settings as the ai/ scripts)
import faces
import link_guests
import matcher
import security

APP_DIR = Path(__file__).resolve().parent
STATIC_DIR = APP_DIR / "static"
PREVIEW_DIR = db.PREVIEW_DIR.resolve()  # the photo sorter's 512 px copies (Data/previews)
WORK_DIR = db.WORK_DIR.resolve()        # its upright 1600 px copies (Data/work): for sharing

GUEST_HOST = os.getenv("GUEST_HOST", "127.0.0.1")
GUEST_PORT = int(os.getenv("GUEST_PORT", "8000"))
STUDIO_NAME = os.getenv("STUDIO_NAME", "Photo Studio")

# uploads bigger than 1 MB would be put in a temporary file: keep the selfie in memory instead
# (security.Guard refuses anything bigger than SELFIE_MAX_MB)
MultiPartParser.spool_max_size = int(security.SELFIE_MAX_MB * 1024 * 1024) + 1024 * 1024

SLUG_RE = re.compile(r"^[a-z0-9]+(-[a-z0-9]+)*$")  # same rule as the guest_events table
PHONE_RE = re.compile(r"^[6-9][0-9]{9}$")          # same rule as the guest_visitors table
# photo formats a guest may send. Only these readers are tried, so no other file type is ever parsed.
# JPEG also reads MPO (the JPEG many Samsung/Sony phones write); HEIF = iPhone HEIC (pillow-heif).
register_heif_opener()
Image.init()
SELFIE_FORMATS = [f for f in ("JPEG", "PNG", "WEBP", "HEIF", "AVIF", "GIF", "BMP", "TIFF") if f in Image.OPEN]
SELFIE_SIDE = 1600  # same size the face finder works at (ai/face_engine.py WORK_SIZE)
MB = 1024 * 1024

# docs_url/redoc_url/openapi_url=None: no automatic API pages, guests only see what we build
app = FastAPI(title="Guest photos", docs_url=None, redoc_url=None, openapi_url=None)
app.add_middleware(security.Guard)
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


# ---------- checks ----------

def find_event(slug):
    """The event {id, name, client_id} of this link, or a 404 error with a friendly message."""
    if not SLUG_RE.fullmatch(slug or ""):
        raise HTTPException(404, "This event link is not valid. Please scan the QR code again.")
    event = db.fetch_one("SELECT id, name, client_id FROM guest_events WHERE slug = %s", (slug,))
    if not event:
        raise HTTPException(404, "We could not find this event. Please scan the QR code again.")
    return event


def clean_name(name):
    name = " ".join("".join(c if c.isprintable() else " " for c in name).split())
    if not any(c.isalpha() for c in name) or len(name) > 100:
        raise HTTPException(400, "Please enter your name.")
    return name


def clean_phone(phone):
    """10 digits. Spaces, dashes, a leading 0 and +91 are fine."""
    digits = re.sub(r"[\s()./-]", "", phone)
    digits = re.sub(r"^(\+91|0091|91(?=\d{10}$)|0)", "", digits)
    if not PHONE_RE.fullmatch(digits):
        raise HTTPException(400, "Please enter a valid 10-digit mobile number.")
    return digits


def ticked(value):
    return value.strip().lower() in ("true", "on", "yes", "1")


def read_selfie(upload):
    """The selfie as an upright picture of at most SELFIE_SIDE px, after checking it is a photo."""
    data = upload.file.read()
    if not data:
        raise HTTPException(400, "We did not receive a photo. Please try again.")
    try:
        with Image.open(io.BytesIO(data), formats=SELFIE_FORMATS) as img:
            img.seek(0)                      # animated GIF/WEBP: the first picture
            img.draft("RGB", (SELFIE_SIDE, SELFIE_SIDE))
            img = ImageOps.exif_transpose(img)
            img.thumbnail((SELFIE_SIDE, SELFIE_SIDE))
            if img.mode in ("RGBA", "LA", "PA") or (img.mode == "P" and "transparency" in img.info):
                rgba = img.convert("RGBA")
                img = Image.new("RGB", rgba.size, "white")
                img.paste(rgba, mask=rgba.getchannel("A"))
            return img.convert("RGB")
    except Image.DecompressionBombError:
        raise HTTPException(413, "The photo is too large. Please choose a smaller one.")
    except (UnidentifiedImageError, OSError, SyntaxError, ValueError, EOFError):
        raise HTTPException(400, "This file is not a photo we can open. Please take a new selfie.")


def message_page(status, message):
    """A small mobile-friendly page for errors on addresses the browser opens itself."""
    return HTMLResponse(
        "<!doctype html><html lang='en'><head><meta charset='utf-8'>"
        "<meta name='viewport' content='width=device-width, initial-scale=1'>"
        f"<title>{escape(STUDIO_NAME)}</title></head>"
        "<body style='font-family:system-ui,sans-serif;padding:24px;line-height:1.5'>"
        f"<h2>{escape(STUDIO_NAME)}</h2><p>{escape(message)}</p>"
        "<p><a href='javascript:history.back()'>Back</a></p></body></html>",
        status_code=status,
    )


# ---------- the guest's own photos ----------

def my_photos(guest, extra="", params=()):
    """Photos matched for THIS guest and still belonging to the event's client, best first."""
    return db.fetch_all(
        "SELECT p.id, p.preview_path, p.work_path, p.path, p.client_file FROM guest_matches m "
        "JOIN photos p ON p.id = m.photo_id JOIN guest_events e ON e.id = %s AND e.client_id = p.client_id "
        f"WHERE m.guest_id = %s {extra} ORDER BY m.similarity DESC, p.id",
        (guest["event_id"], guest["id"], *params),
    )


def my_photo(request, slug, photo_id):
    found = my_photos(security.guest_of(request, slug), "AND p.id = %s", (photo_id,))
    if not found:  # not there, or somebody else's: the same answer
        raise HTTPException(404, "Photo not found")
    return found[0]


def original_file(photo):
    """The original; when its drive is not connected, the copy in Clients/. None when both are gone."""
    for name in (photo["path"], photo["client_file"]):
        if name and Path(name).is_file():
            return Path(name)
    return None


# ---------- pages and API ----------

@app.get("/event/{slug}")
def event_page(slug: str):
    try:
        find_event(slug)
    except HTTPException as e:
        return message_page(e.status_code, e.detail)
    return FileResponse(STATIC_DIR / "event.html", headers={"Cache-Control": "no-cache"})


@app.get("/api/event/{slug}")
def event_info(slug: str):
    return {"event": find_event(slug)["name"], "studio": STUDIO_NAME, "maxMb": security.SELFIE_MAX_MB,
            "faceDays": round(link_guests.FACE_DAYS, 1)}


@app.post("/api/event/{slug}/selfie")
def receive_selfie(
    request: Request, response: Response, slug: str,
    name: str = Form(""), phone: str = Form(""),
    consent: str = Form(""), marketing: str = Form(""),
    selfie: UploadFile = File(...),
):
    event = find_event(slug)
    if not ticked(consent):
        raise HTTPException(400, "Please tick the box that lets us use your selfie.")
    name, phone, wants_offers = clean_name(name), clean_phone(phone), ticked(marketing)

    img = read_selfie(selfie)
    try:
        embedding, picture = faces.selfie_face(img)
    except (faces.NoFaceError, faces.ManyFacesError) as e:
        raise HTTPException(422, str(e))
    finally:
        selfie.file.close()
        del img
    # only real searches count, so retaking a dark selfie does not lock a guest out
    if wait := security.phone_limit.hit((event["id"], phone)):
        raise HTTPException(429, security.wait_message(wait), {"Retry-After": str(wait)})

    found = matcher.find_photos(event["client_id"], embedding)  # [(photo_id, similarity)], best first
    token, token_hash = security.new_token()
    values = {
        "event": event["id"], "name": name, "phone": phone, "offers": wants_offers,
        "hash": token_hash, "hours": security.SESSION_HOURS,
        "face": [float(v) for v in embedding], "picture": picture, "days": link_guests.FACE_DAYS,
    }
    # The same phone number in the same event is the same guest: the row is updated and an older
    # session ends. The photos are always those of the new selfie, so typing somebody else's number
    # never shows that person's photos.
    with db.get_conn() as conn, conn.cursor() as cur:
        link_guests.forget_old_faces(cur)
        cur.execute(
            "INSERT INTO guest_visitors (event_id, name, phone, consent_given, marketing_consent, marketing_consent_time, "
            "token_hash, token_expires_at, face_embedding, face_crop, face_until) VALUES (%(event)s, %(name)s, %(phone)s, "
            "TRUE, %(offers)s, CASE WHEN %(offers)s THEN now() END, %(hash)s, now() + %(hours)s * interval '1 hour', "
            "%(face)s, %(picture)s, now() + %(days)s * interval '1 day') "
            "ON CONFLICT (event_id, phone) DO UPDATE SET name = EXCLUDED.name, consent_time = now(), updated_at = now(), "
            "marketing_consent = EXCLUDED.marketing_consent, marketing_consent_time = EXCLUDED.marketing_consent_time, "
            "token_hash = EXCLUDED.token_hash, token_expires_at = EXCLUDED.token_expires_at, "
            "face_embedding = EXCLUDED.face_embedding, face_crop = EXCLUDED.face_crop, face_until = EXCLUDED.face_until "
            "RETURNING id",
            values,
        )
        guest_id = cur.fetchone()[0]
        cur.execute("DELETE FROM guest_matches WHERE guest_id = %s", (guest_id,))
        if found:
            execute_values(cur, "INSERT INTO guest_matches (guest_id, photo_id, similarity) VALUES %s",
                           [(guest_id, pid, round(sim, 4)) for pid, sim in found])
    try:
        link_guests.link_guest(guest_id)
    except Exception:  # noqa: BLE001 - the guest still gets the photos; the next import tries again
        logging.exception("guest %s was not linked to a person", guest_id)
    security.set_session(response, request, slug, token)
    response.headers["Cache-Control"] = "no-store"
    return {"photos": [pid for pid, _ in found]}


@app.get("/api/event/{slug}/photos")
def guest_photos(request: Request, response: Response, slug: str):
    """All matched photos. Only numbers, so even thousands are quick; the page then asks for the
    thumbnails a part at a time."""
    response.headers["Cache-Control"] = "no-store"
    return {"photos": [p["id"] for p in my_photos(security.guest_of(request, slug))]}


@app.get("/api/event/{slug}/photos/{photo_id}/thumb")
def guest_thumb(request: Request, slug: str, photo_id: int):
    photo = my_photo(request, slug, photo_id)
    preview = Path(photo["preview_path"]).resolve() if photo["preview_path"] else None
    if not preview or preview.parent != PREVIEW_DIR or not preview.is_file():
        raise HTTPException(404, "Photo not found")
    return FileResponse(preview, media_type="image/jpeg", headers={"Cache-Control": "private, max-age=3600"})


@app.get("/api/event/{slug}/photos/{photo_id}/download")
def guest_download(request: Request, slug: str, photo_id: int):
    try:
        file = original_file(my_photo(request, slug, photo_id))
    except HTTPException as e:
        return message_page(e.status_code, e.detail)
    if not file:
        return message_page(404, "This photo is not available right now. Please ask the studio.")
    return FileResponse(file, filename=file.name, headers={"Cache-Control": "no-store"})


SHARE_SIDE = 1600  # WhatsApp makes photos about this size anyway


@app.get("/api/event/{slug}/photos/{photo_id}/share")
def guest_share(request: Request, slug: str, photo_id: int):
    """A photo for WhatsApp and the like, 1600 px: quick to send from a phone. The upright work
    copy when there is one; else made from the original in memory (nothing is written); else the
    512 px preview (a RAW original that cannot be read here)."""
    photo = my_photo(request, slug, photo_id)
    name = Path(photo["path"] or f"photo-{photo_id}").stem + ".jpg"
    headers = {"Cache-Control": "no-store", "Content-Disposition": f'inline; filename="{name}"'}
    work = Path(photo["work_path"]).resolve() if photo["work_path"] else None
    if work and work.parent == WORK_DIR and work.is_file():
        return FileResponse(work, media_type="image/jpeg", headers=headers)
    file = original_file(photo)
    if file:
        try:
            with Image.open(file) as img:
                img.draft("RGB", (SHARE_SIDE, SHARE_SIDE))  # JPEG: decode at a smaller size, much quicker
                small = ImageOps.exif_transpose(img).convert("RGB")
            small.thumbnail((SHARE_SIDE, SHARE_SIDE), Image.LANCZOS)
            out = io.BytesIO()
            small.save(out, "JPEG", quality=88)
            return Response(out.getvalue(), media_type="image/jpeg", headers=headers)
        except (UnidentifiedImageError, OSError):
            pass
    preview = Path(photo["preview_path"]).resolve() if photo["preview_path"] else None
    if preview and preview.parent == PREVIEW_DIR and preview.is_file():
        return FileResponse(preview, media_type="image/jpeg", headers=headers)
    raise HTTPException(404, "This photo is not available right now. Please ask the studio.")


@app.post("/api/event/{slug}/selection")
def save_selection(request: Request, slug: str, photos: list[int] = Body(..., embed=True)):
    """Save which matched photos are ticked. Numbers that are not this guest's are ignored."""
    guest = security.guest_of(request, slug)
    with db.get_conn() as conn, conn.cursor() as cur:
        cur.execute("UPDATE guest_matches SET selected = (photo_id = ANY(%s::int[])) WHERE guest_id = %s",
                    ([n for n in photos if 0 < n < 2**31], guest["id"]))
    files = [original_file(p) for p in my_photos(guest, "AND m.selected")]
    there = [f for f in files if f]
    return {"selected": len(files), "missing": len(files) - len(there), "bytes": sum(f.stat().st_size for f in there)}


class _Pipe:
    """What zipfile writes, taken out again piece by piece: the ZIP is never whole in memory or on disk."""

    def __init__(self):
        self.parts = []

    def write(self, data):
        self.parts.append(bytes(data))
        return len(data)

    def flush(self):
        pass

    def take(self):
        out, self.parts = b"".join(self.parts), []
        return out


def zip_stream(files):
    """The files, unchanged and not packed smaller (photos already are), as a ZIP."""
    pipe, names = _Pipe(), set()
    with zipfile.ZipFile(pipe, "w", zipfile.ZIP_STORED) as z:
        for file in files:
            name, n = file.name, 2
            while name.lower() in names:
                name, n = f"{file.stem} ({n}){file.suffix}", n + 1
            names.add(name.lower())
            try:
                source = open(file, "rb")
            except OSError:
                continue  # its drive was removed just now: the others still arrive
            with source:
                info = zipfile.ZipInfo.from_file(file, name, strict_timestamps=False)
                with z.open(info, "w", force_zip64=info.file_size > 2**31 - 1) as target:
                    while data := source.read(MB):
                        target.write(data)
                        yield pipe.take()
    yield pipe.take()


@app.get("/api/event/{slug}/download.zip")
def guest_zip(request: Request, slug: str):
    try:
        guest = security.guest_of(request, slug)
    except HTTPException as e:
        return message_page(e.status_code, e.detail)
    files = [f for p in my_photos(guest, "AND m.selected") if (f := original_file(p))]
    if not files:
        return message_page(404, "No photos are selected, or they are not available right now.")
    return StreamingResponse(zip_stream(files), media_type="application/zip", headers={
        "Content-Disposition": f'attachment; filename="{slug}-photos.zip"', "Cache-Control": "no-store",
    })


@app.post("/api/event/{slug}/end")
def end_session(request: Request, response: Response, slug: str):
    if guest := security.session(request, slug):
        with db.get_conn() as conn, conn.cursor() as cur:
            cur.execute("UPDATE guest_visitors SET token_hash = NULL, token_expires_at = NULL WHERE id = %s", (guest["id"],))
    response.delete_cookie(security.COOKIE, path=security.cookie_path(slug))
    return {"ok": True}


if __name__ == "__main__":
    import uvicorn

    # load the face models in the background now, so the first guest does not wait for them
    threading.Thread(target=faces.warm_up, daemon=True).start()
    print(f"Guest app: http://localhost:{GUEST_PORT}/event/test   (Ctrl+C to stop)")
    # proxy headers only from this PC: the tunnel runs here and passes on the guest's own address
    uvicorn.run(app, host=GUEST_HOST, port=GUEST_PORT, proxy_headers=True, forwarded_allow_ips="127.0.0.1,::1")
