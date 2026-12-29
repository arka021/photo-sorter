"""
Make the QR code of an event: guests scan it with their phone camera and the event page opens.

    .\\ai\\venv\\Scripts\\python.exe guest_app\\make_qr.py <slug> <https address of the guest app> [--open]

    e.g. .\\ai\\venv\\Scripts\\python.exe guest_app\\make_qr.py test https://some-words.trycloudflare.com --open

Saves Data/guest/qr/<slug>.png (the QR with the event name under it) and prints the link.
--open shows the picture straight away. The address is the tunnel's https address, or this PC's
address on the Wi-Fi (http://192.168.x.x:8000, GUEST_HOST=0.0.0.0 in .env): there only phones on the
same Wi-Fi get in, and they take the selfie with their normal camera (a live camera needs https).
"""

import ipaddress
import os
import sys
from urllib.parse import urlsplit
from pathlib import Path

import qrcode
from PIL import Image, ImageDraw, ImageFont

import db  # same database and .env as the guest app

APP_DIR = Path(__file__).resolve().parent
QR_DIR = db.GUEST_DIR / "qr"  # Data/guest/qr


def font(size):
    for name in ("segoeui.ttf", "arial.ttf"):  # Windows fonts; fall back to Pillow's own
        try:
            return ImageFont.truetype(name, size)
        except OSError:
            pass
    return ImageFont.load_default(size)


def wifi_address(url):
    """http://<private network address>:<port>, which only phones on the same Wi-Fi can open"""
    parts = urlsplit(url)
    try:
        ip = ipaddress.ip_address(parts.hostname or "")
    except ValueError:
        return False
    return parts.scheme == "http" and ip.is_private and not ip.is_loopback  # localhost: only this PC


def make(slug, base_url):
    event = db.get_event(slug)
    if not event:
        sys.exit(f"No guest event with slug '{slug}' (see the guest_events table)")
    base_url = base_url.rstrip("/")
    if not (base_url.startswith("https://") or wifi_address(base_url)):
        sys.exit("Give the tunnel's https address, or http://<this PC's Wi-Fi address>:<port>")
    link = f"{base_url}/event/{slug}"

    qr = qrcode.QRCode(error_correction=qrcode.constants.ERROR_CORRECT_M, box_size=14, border=4)
    qr.add_data(link)
    qr.make(fit=True)
    code = qr.make_image(fill_color="black", back_color="white").convert("RGB")

    # the event name and a short line under the code, for printing
    studio = os.getenv("STUDIO_NAME", "")
    lines = [(event["name"], font(42)), ("Scan to find your photos", font(30))]
    if studio:
        lines.append((studio, font(26)))
    pad, gap = 30, 12
    heights = [f.getbbox(t)[3] for t, f in lines]
    sheet = Image.new("RGB", (code.width, code.height + pad + sum(heights) + gap * len(lines)), "white")
    sheet.paste(code, (0, 0))
    draw = ImageDraw.Draw(sheet)
    y = code.height
    for (text, f), h in zip(lines, heights):
        draw.text(((sheet.width - draw.textlength(text, font=f)) / 2, y), text, fill="black", font=f)
        y += h + gap

    QR_DIR.mkdir(parents=True, exist_ok=True)
    out = QR_DIR / f"{slug}.png"
    sheet.save(out)
    print(f"Link: {link}")
    print(f"QR code saved: {out}")
    return out


if __name__ == "__main__":
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    if len(args) != 2:
        sys.exit(__doc__)
    path = make(args[0], args[1])
    if "--open" in sys.argv:
        os.startfile(path)  # Windows: open in the default picture viewer
