// Infinite Zoom Reel: request handlers (the routes are in routes/zoom.js).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { db } from '../config/db.js';
import { REELS_DIR } from '../config/paths.js';
import { HttpError, int, wrap } from '../services/http.js';
import { job, jobStatus, startJob } from '../services/jobs.js';
import { folderPhotos } from '../services/reels.js';
import { ZOOM_AUDIO, ZOOM_MIN, ZOOM_MUSIC, ZOOM_PREVIEWS, runZoomLayout, safeFileName, zoomItems } from '../services/zoom.js';

// the photos of a folder or person, with name and whether the original is still on disk
export const getZoomReelsPhotos = wrap(async (req, res) => {
  const pool = await db();
  const clientId = int(req.query.client);
  const pick = req.query.person !== undefined && req.query.person !== '' ? { person: int(req.query.person) } : { label: String(req.query.label || '') };
  if (pick.label === '') throw new HttpError(400, 'Choose a folder');
  const list = await folderPhotos(pool, clientId, pick);
  const rows = (await pool.query('SELECT id, path FROM photos WHERE id = ANY($1)', [list.map((p) => p.id)])).rows;
  const byId = new Map(rows.map((r) => [r.id, r]));
  res.json({
    photos: list.map((p) => {
      const r = byId.get(p.id);
      return { id: p.id, name: path.basename(r.path.replace(/\\/g, '/')), taken: p.taken_at, original: fs.existsSync(r.path) };
    }),
  });
});

// crop and card of every photo: what the page moved by hand is kept, the rest is automatic
export const postZoomReelsLayout = wrap(async (req, res) => {
  res.json({ layout: await runZoomLayout(zoomItems(req.body?.items)) });
});

// an optional song: kept in reel-uploads/zoom-music/
export const postZoomReelsMusic = wrap(async (req, res) => {
  const ext = ZOOM_AUDIO[String(req.get('content-type')).split(';')[0]];
  if (!ext || !req.body?.length) throw new HttpError(400, 'Choose a music file (MP3, M4A, WAV, OGG or FLAC)');
  fs.mkdirSync(ZOOM_MUSIC, { recursive: true });
  const name = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}${ext}`;
  fs.writeFileSync(path.join(ZOOM_MUSIC, name), req.body);
  res.json({ music: name });
});

// make the preview (preview: true, 270x480) or the full video
export const postZoomReelsRender = wrap(async (req, res) => {
  if (job.running) throw new HttpError(409, `"${job.title}" is still running`);
  const pool = await db();
  const preview = !!req.body?.preview;
  const items = zoomItems(req.body?.items, { min: ZOOM_MIN });
  const client = (await pool.query('SELECT id, name FROM clients WHERE id = $1', [int(req.body?.client)])).rows[0];
  if (!client) throw new HttpError(400, 'This client no longer exists');
  const found = (await pool.query('SELECT count(*)::int AS n FROM photos WHERE id = ANY($1) AND client_id = $2', [items.map((i) => i.id), client.id])).rows[0].n;
  if (found !== new Set(items.map((i) => i.id)).size) throw new HttpError(400, 'A photo of this reel no longer exists');
  const speed = Math.max(0.5, Math.min(2, Number(req.body?.speed) || 1));
  const music = req.body?.music ? String(req.body.music) : null;
  if (music && (!/^[\w-]+\.(mp3|m4a|aac|wav|ogg|flac)$/.test(music) || !fs.existsSync(path.join(ZOOM_MUSIC, music)))) {
    throw new HttpError(400, 'The music file is missing, choose it again');
  }

  for (const f of fs.readdirSync(os.tmpdir())) { // layouts of earlier renders
    if (/^photo-sorter-zoom-render-\d+\.json$/.test(f)) fs.rmSync(path.join(os.tmpdir(), f), { force: true });
  }
  const layoutFile = path.join(os.tmpdir(), `photo-sorter-zoom-render-${Date.now()}.json`);
  fs.writeFileSync(layoutFile, JSON.stringify(items));
  const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
  let out;
  if (preview) {
    fs.mkdirSync(ZOOM_PREVIEWS, { recursive: true });
    for (const f of fs.readdirSync(ZOOM_PREVIEWS)) fs.rmSync(path.join(ZOOM_PREVIEWS, f), { force: true }); // only the newest is kept
    out = path.join(ZOOM_PREVIEWS, `preview-${stamp}.mp4`);
  } else {
    const dir = path.join(REELS_DIR, safeFileName(client.name));
    fs.mkdirSync(dir, { recursive: true });
    const what = String(req.body?.folder || 'photos').slice(0, 60);
    out = path.join(dir, `${safeFileName(`infinite zoom - ${what}`)} - ${stamp}.mp4`);
  }
  const args = ['infinite_zoom.py', '--layout', layoutFile, '--speed', String(speed), '--out', out];
  if (preview) args.push('--preview');
  if (music) args.push('--music', path.join(ZOOM_MUSIC, music));
  startJob(
    { kind: 'zoomreel', title: preview ? 'Infinite zoom preview' : `Making an infinite zoom reel (${items.length} photos)`, clientId: client.id, clientName: client.name },
    [{ id: 'zoom', label: preview ? 'Making the preview' : 'Making the video', args }],
  );
  job.zoom = { preview, file: preview ? path.basename(out) : path.relative(REELS_DIR, out).split(path.sep).join('/'), layoutFile };
  res.json(jobStatus());
});
