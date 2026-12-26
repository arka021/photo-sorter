// Every folder the web server uses, in one place (the Python scripts have the same list in
// ai/paths.py).
//
//   photo-sorter/
//     Application/   code only: backend/, frontend/, ai/, guest_app/, database/, .env
//     Clients/       photos only: one folder per client (events, People, Backup)
//     Data/          made by the app: previews, work copies, reels, models, database backups, ...
//
// Clients/ and Data/ are never in Git. PHOTO_SORTER_DATA / PHOTO_SORTER_CLIENTS in .env can move them.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

export const BACKEND_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const APP_DIR = path.dirname(BACKEND_DIR); // Application/
export const ROOT = path.dirname(APP_DIR); // photo-sorter/
export const ENV_FILE = path.join(APP_DIR, '.env');
dotenv.config({ path: ENV_FILE });

export const AI_DIR = path.join(APP_DIR, 'ai');
export const GUEST_APP_DIR = path.join(APP_DIR, 'guest_app');
export const SCHEMA_FILE = path.join(APP_DIR, 'database', 'schema.sql');
export const FOLDER_RULES = path.join(AI_DIR, 'folder_rules.json');
export const CLIENT_DIST = path.join(APP_DIR, 'frontend', 'dist'); // React build (npm run build in frontend/)

export const DATA_DIR = path.resolve(process.env.PHOTO_SORTER_DATA || path.join(ROOT, 'Data'));
export const CLIENTS_DIR = path.resolve(process.env.PHOTO_SORTER_CLIENTS || path.join(ROOT, 'Clients'));

export const PREVIEW_DIR = path.join(DATA_DIR, 'previews');
export const WORK_DIR = path.join(DATA_DIR, 'work');
export const REELS_DIR = path.join(DATA_DIR, 'reels');
export const ALBUMS_DIR = path.join(DATA_DIR, 'albums'); // written by ai/export_album.py
export const TEMPLATES_DIR = path.join(DATA_DIR, 'templates');
export const REEL_UPLOADS = path.join(DATA_DIR, 'reel-uploads');
export const FAV_DIR = path.join(DATA_DIR, 'favorites');
export const GUEST_QR_DIR = path.join(DATA_DIR, 'guest', 'qr');
export const SETTINGS_FILE = path.join(DATA_DIR, 'app-settings.json');

// before Clients/ (kept until every client has its folder)
export const SORTED_DIR = path.join(ROOT, 'sorted');
export const BACKUP_DIR = path.join(ROOT, 'duplicates_backup');
export const REVIEW_BACKUP_DIR = path.join(ROOT, 'review_backup');
export const SIMILAR_BACKUP_DIR = path.join(ROOT, 'backup', 'similar');
