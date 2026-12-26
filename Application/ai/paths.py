"""Every folder the Python scripts use, in one place (the web server has the same list in
backend/config/paths.js).

    photo-sorter/
      Application/   code only: ai/, backend/, frontend/, guest_app/, database/, .env
      Clients/       photos only: one folder per client (events, People, Backup)
      Data/          made by the app: previews, work copies, reels, models, database backups, ...

Clients/ and Data/ are never in Git. PHOTO_SORTER_DATA / PHOTO_SORTER_CLIENTS in .env can move them.
"""
import os
from pathlib import Path

from dotenv import load_dotenv

APP_DIR = Path(__file__).resolve().parent.parent  # Application/
ROOT = APP_DIR.parent  # photo-sorter/
ENV_FILE = APP_DIR / ".env"
load_dotenv(ENV_FILE)

AI_DIR = APP_DIR / "ai"
DATABASE_DIR = APP_DIR / "database"
SCHEMA = DATABASE_DIR / "schema.sql"

DATA_DIR = Path(os.getenv("PHOTO_SORTER_DATA") or ROOT / "Data").resolve()
CLIENTS_DIR = Path(os.getenv("PHOTO_SORTER_CLIENTS") or ROOT / "Clients").resolve()

PREVIEW_DIR = DATA_DIR / "previews"  # 512 px copies shown in the app
WORK_DIR = DATA_DIR / "work"  # full-size JPG work copies of RAW / HEIC photos
REELS_DIR = DATA_DIR / "reels"
ALBUMS_DIR = DATA_DIR / "albums"
MODELS_DIR = DATA_DIR / "models"
GUEST_DIR = DATA_DIR / "guest"  # guest app: qr/ and selfies/
