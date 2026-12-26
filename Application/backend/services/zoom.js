// Infinite Zoom Reel: picking photos and running ai/zoom_layout.py.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PYTHON } from '../config/app.js';
import { AI_DIR, REEL_UPLOADS } from '../config/paths.js';
import { HttpError, int } from './http.js';

// ai/zoom_layout.py works out each photo's 4:3 crop (faces kept whole) and where the next
// photo's card sits (a plain spot, away from faces); ai/infinite_zoom.py draws the video.
// The page can move any crop or card by hand; those are sent back and kept.
// Previews (270x480) go to a temp folder; the export goes to reels/<client>/ like other reels.

export const ZOOM_PREVIEWS = path.join(os.tmpdir(), 'photo-sorter-zoom-previews');

export const ZOOM_MUSIC = path.join(REEL_UPLOADS, 'zoom-music');

export const ZOOM_MIN = 10, ZOOM_MAX = 20;

export const ZOOM_AUDIO = { 'audio/mpeg': '.mp3', 'audio/mp3': '.mp3', 'audio/mp4': '.m4a', 'audio/x-m4a': '.m4a', 'audio/aac': '.aac',
  'audio/wav': '.wav', 'audio/x-wav': '.wav', 'audio/wave': '.wav', 'audio/ogg': '.ogg', 'audio/flac': '.flac', 'audio/x-flac': '.flac' };

export const safeFileName = (text) => String(text).replace(/[<>:"/\\|?*]/g, '_').trim() || 'reel';

// items from the page: [{ id, crop?: [fx, fy, fw], card?: [x, y] }] in reel order, checked
export function zoomItems(items, { min = 2 } = {}) {
  if (!Array.isArray(items) || items.length < min) throw new HttpError(400, `Pick at least ${min} photos`);
  if (items.length > ZOOM_MAX) throw new HttpError(400, `Pick at most ${ZOOM_MAX} photos`);
  const nums = (v, n, lo, hi) => Array.isArray(v) && v.length === n && v.every((x) => Number.isFinite(Number(x)) && x >= lo && x <= hi);
  return items.map((it) => ({
    id: int(it?.id),
    ...(nums(it?.crop, 3, 0, 1) ? { crop: it.crop.map(Number) } : {}),
    ...(nums(it?.card, 2, 0, 1080) ? { card: it.card.map(Number) } : {}),
  }));
}

export function runZoomLayout(items) {
  const file = path.join(os.tmpdir(), `photo-sorter-zoom-layout-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.json`);
  fs.writeFileSync(file, JSON.stringify(items));
  return new Promise((resolve, reject) => {
    execFile(PYTHON, ['zoom_layout.py', '--input', file], { cwd: AI_DIR, timeout: 2 * 60 * 1000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => {
        fs.rmSync(file, { force: true });
        if (err) return reject(new HttpError(400, (stderr || err.message).trim().split('\n').pop()));
        try { resolve(JSON.parse(stdout)); } catch { reject(new HttpError(500, 'Could not read the layout')); }
      });
  });
}
