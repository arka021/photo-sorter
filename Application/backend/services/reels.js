// Reels: demo reel templates, the photos of a reel, favorite songs and effects.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PYTHON } from '../config/app.js';

import { AI_DIR, FAV_DIR, REELS_DIR, REEL_UPLOADS, TEMPLATES_DIR } from '../config/paths.js';
import { HttpError, int } from './http.js';

// a reel file inside reels/, given as "<client>/<file>.mp4"
export function reelPath(rel) {
  const full = path.resolve(REELS_DIR, String(rel || ''));
  if (!full.startsWith(REELS_DIR + path.sep) || path.extname(full).toLowerCase() !== '.mp4' || !fs.existsSync(full)) {
    throw new HttpError(404, 'Reel not found');
  }
  return full;
}

// templates/<id>/demo.<ext> (the uploaded video), meta.json (name), and from
// ai/analyze_template.py: template.json (length, cuts, shots), audio.m4a (preview only), thumb.jpg

export const VIDEO_EXT = new Set(['.mp4', '.mov', '.m4v', '.webm', '.mkv', '.avi', '.3gp']);

export function readTemplate(id) {
  if (!/^[\w-]{1,40}$/.test(id)) return null;
  const dir = path.join(TEMPLATES_DIR, id);
  try {
    const t = JSON.parse(fs.readFileSync(path.join(dir, 'template.json'), 'utf8'));
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
    const demo = fs.readdirSync(dir).find((f) => f.startsWith('demo.'));
    const base = `/api/template-files/${id}`;
    return {
      id, name: meta.name, created: meta.created, ...t,
      demoUrl: demo ? `${base}/${demo}` : null,
      audioUrl: t.audio ? `${base}/audio.m4a` : null,
      thumbUrl: `${base}/thumb.jpg`,
    };
  } catch {
    return null;
  }
}

// the pictures of a demo (one per shot), to use in a reel made in the style of another demo.
// Demos uploaded before this existed get their pictures the first time they are asked for.
export const framesRunning = new Map();

export function templateFrames(t) {
  const dir = path.join(TEMPLATES_DIR, t.id);
  const framesDir = path.join(dir, 'frames');
  const list = () => (fs.existsSync(framesDir) ? fs.readdirSync(framesDir).filter((f) => /^\d{2,3}\.jpg$/.test(f)).sort() : []);
  if (list().length >= t.shots.length) return Promise.resolve(list());
  if (!framesRunning.has(t.id)) {
    const demo = fs.readdirSync(dir).find((f) => f.startsWith('demo.'));
    if (!demo) return Promise.resolve(list());
    framesRunning.set(t.id, new Promise((resolve) => {
      execFile(PYTHON, ['analyze_template.py', '--frames', path.join(dir, demo), dir],
        { cwd: AI_DIR, timeout: 5 * 60 * 1000, windowsHide: true }, () => resolve());
    }).finally(() => framesRunning.delete(t.id)));
  }
  return framesRunning.get(t.id).then(list);
}

// POST /api/reels/draft picks the photos (spread over the folder) and gives one slot per photo,
// with how long it is on screen. The page lets the user replace any photo (another photo of the
// client, or a new uploaded image) and shows a live preview; POST /api/reels then makes the video
// with exactly those photos (items).

export const FADE = 0.5;       // same numbers as ai/make_reel.py

export const MIN_SHOW = 2.2;

export const MAX_PHOTOS = 12;

export function slideshowSlots(seconds) {
  const n = Math.max(1, Math.min(MAX_PHOTOS, Math.floor((seconds - FADE) / (MIN_SHOW - FADE))));
  const show = (seconds + (n - 1) * FADE) / n;
  return Array.from({ length: n }, (_, i) => +(i === n - 1 ? show : show - FADE).toFixed(3));
}

export async function folderPhotos(pool, clientId, { label, person }) {
  const rows = person !== undefined
    ? (await pool.query(`
        SELECT DISTINCT p.id, p.taken_at FROM photos p JOIN faces f ON f.photo_id = p.id
        WHERE p.client_id = $1 AND f.person_cluster = $2 AND p.preview_path IS NOT NULL`, [clientId, person])).rows
    : (await pool.query(`
        SELECT p.id, p.taken_at FROM photos p JOIN events e ON e.id = p.event_id
        WHERE p.client_id = $1 AND e.label = $2 AND p.preview_path IS NOT NULL`, [clientId, label])).rows;
  return rows.sort((a, b) => (a.taken_at === null) - (b.taken_at === null)
    || String(a.taken_at).localeCompare(String(b.taken_at)) || a.id - b.id);
}

// what the reel is made of, from the request: client, folder/person, length, demo style
// The client is optional: without one, every picture is chosen in the editor (pictures of the
// demo reels, or uploaded ones).
export async function reelInput(pool, body) {
  const seconds = [15, 30, 45, 60].includes(Number(body?.seconds)) ? Number(body.seconds) : 30;
  let style = null;
  if (body?.template) {
    style = readTemplate(String(body.template));
    if (!style) throw new HttpError(404, 'This demo reel was deleted');
  }
  if (body?.client === undefined || body.client === null || body.client === '') return { client: null, seconds, pick: null, style };
  const client = (await pool.query('SELECT id, name FROM clients WHERE id = $1', [int(body?.client)])).rows[0];
  if (!client) throw new HttpError(400, 'This client no longer exists');
  let pick;
  if (body?.person !== undefined && body.person !== null && body.person !== '') pick = { person: int(body.person) };
  else {
    const label = String(body?.label || '').trim();
    if (!label) throw new HttpError(400, 'Choose a folder');
    pick = { label };
  }
  return { client, seconds, pick, style };
}

// items from the page -> what make_reel.py reads: [{ photo: id } | { file: path }]
export async function reelItems(pool, items) {
  if (!Array.isArray(items) || !items.length) return null;
  if (items.length > 80) throw new HttpError(400, 'Too many photos');
  const empty = items.filter((x) => !x).length;
  if (empty) throw new HttpError(400, `${empty} place${empty > 1 ? 's have' : ' has'} no picture yet`);
  const ids = items.filter((x) => x?.photo).map((x) => int(x.photo));
  const found = new Set((await pool.query('SELECT id FROM photos WHERE id = ANY($1)', [ids])).rows.map((r) => r.id));
  return items.map((x) => {
    if (x?.photo) {
      if (!found.has(int(x.photo))) throw new HttpError(400, 'A photo of this reel no longer exists');
      return { photo: int(x.photo) };
    }
    if (x?.frame) { // a picture from a demo reel: "<demo id>/<NN>.jpg"
      const m = /^([\w-]{1,40})\/(\d{2,3}\.jpg)$/.exec(String(x.frame));
      const file = m && path.join(TEMPLATES_DIR, m[1], 'frames', m[2]);
      if (!file || !fs.existsSync(file)) throw new HttpError(400, 'A picture from a demo reel is missing');
      return { file };
    }
    const name = String(x?.upload || '');
    const file = path.join(REEL_UPLOADS, name);
    if (!/^[\w-]+\.(jpg|png|webp)$/.test(name) || !fs.existsSync(file)) throw new HttpError(400, 'An uploaded photo is missing');
    return { file };
  });
}

export const FAV_INDEX = path.join(FAV_DIR, 'favorites.json');

export const readFavs = () => { try { return JSON.parse(fs.readFileSync(FAV_INDEX, 'utf8')); } catch { return []; } };

export const saveFavs = (list) => { fs.mkdirSync(FAV_DIR, { recursive: true }); fs.writeFileSync(FAV_INDEX, JSON.stringify(list, null, 2)); };

export const favTrack = (f) => ({
  id: `fav:${f.id}`, favId: f.id, source: 'favorite', title: f.title, artist: f.from ? `from demo “${f.from}”` : '',
  image: null, preview: `/api/favorite-files/${f.id}.m4a`, duration: f.duration, created: f.created,
});

// the reel's zoom / movement, chosen in the editor: none unless it is turned on
// effect = { on, kind, strength (5-40 %), start, duration (seconds of the reel) }
export const REEL_EFFECTS = ['zoom-in', 'zoom-out', 'zoom-in-out', 'pan-left', 'pan-right', 'pan-up', 'pan-down'];

export function reelEffectArgs(effect) {
  if (!effect?.on) return [];
  if (!REEL_EFFECTS.includes(effect.kind)) throw new HttpError(400, 'Unknown effect');
  const num = (v, lo, hi) => Math.max(lo, Math.min(hi, Number(v) || 0));
  return ['--effect', effect.kind, '--effect-strength', String(num(effect.strength, 5, 40) / 100),
    '--effect-start', String(num(effect.start, 0, 600)), '--effect-duration', String(num(effect.duration, 0.1, 600))];
}
