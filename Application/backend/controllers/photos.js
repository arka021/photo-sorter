// Photos: details, files, moving between folders: request handlers (the routes are in routes/photos.js).
import fs from 'node:fs';
import path from 'node:path';
import { db } from '../config/db.js';
import { blurrySql } from '../models/clients.js';
import { cleanLabel, ruleFolderNames } from '../models/folders.js';
import { movePhoto } from '../models/photos.js';
import { reveal, sendPhotoFile } from '../services/files.js';
import { HttpError, int, wrap } from '../services/http.js';

export const getPhotos = wrap(async (req, res) => {
  const where = [];
  const params = [];
  const add = (sql, value) => { params.push(value); where.push(sql.replace('?', `$${params.length}`)); };
  if (req.query.client) add('p.client_id = ?', int(req.query.client));
  if (req.query.event === 'none') where.push('p.event_id IS NULL');
  else if (req.query.event) add('p.event_id = ?', int(req.query.event));
  if (req.query.person) add('p.id IN (SELECT photo_id FROM faces WHERE person_cluster = ?)', int(req.query.person));
  if (req.query.label) add('p.event_id IN (SELECT id FROM events WHERE label = ?)', String(req.query.label));
  if (req.query.blur) where.push(`NOT ${blurrySql(req, 'p')}`);
  if (req.query.q) add('p.path ILIKE ?', `%${req.query.q}%`);
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const limit = Math.min(int(req.query.limit) || 120, 500);
  const offset = int(req.query.offset) || 0;

  const pool = await db();
  const total = (await pool.query(`SELECT count(*)::int AS n FROM photos p ${whereSql}`, params)).rows[0].n;
  const { rows } = await pool.query(`
    SELECT p.id, p.path, p.taken_at, p.width, p.height, p.file_size, p.event_id,
           p.preview_path IS NOT NULL AS has_preview
    FROM photos p ${whereSql}
    ORDER BY p.taken_at NULLS LAST, p.id
    LIMIT ${limit} OFFSET ${offset}`, params);
  res.json({ total, limit, offset, photos: rows.map((r) => ({ ...r, name: path.basename(r.path) })) });
});

export const getPhotosById = wrap(async (req, res) => {
  const pool = await db();
  const id = int(req.params.id);
  const photo = (await pool.query(`
    SELECT p.id, p.path, p.file_size, p.width, p.height, p.taken_at, p.camera_make, p.camera_model,
           p.preview_path IS NOT NULL AS has_preview,
           p.client_id, c.name AS client_name, p.event_id, e.label AS event_label,
           p.folder_auto, p.folder_confidence, p.folder_manual,
           d.group_id AS duplicate_group,
           (SELECT array_agg(pc.path ORDER BY pc.path) FROM photo_companions pc WHERE pc.photo_id = p.id) AS companions
    FROM photos p
    LEFT JOIN clients c ON c.id = p.client_id
    LEFT JOIN events e ON e.id = p.event_id
    LEFT JOIN duplicates d ON d.photo_id = p.id
    WHERE p.id = $1`, [id])).rows[0];
  if (!photo) throw new HttpError(404, 'Photo not found');
  const faces = (await pool.query(`
    SELECT f.id, f.bbox, f.person_cluster, pe.name
    FROM faces f LEFT JOIN people pe ON pe.cluster = f.person_cluster
    WHERE f.photo_id = $1 ORDER BY f.id`, [id])).rows;
  // folders this photo can be moved to: the client's folders, plus "unsorted";
  // folderNames: every folder folder_rules.json knows, offered when typing a new one
  const labels = (await pool.query(`
    SELECT label FROM events WHERE client_id = $1 AND label IS NOT NULL
    GROUP BY label ORDER BY label`, [photo.client_id])).rows.map((r) => r.label);
  const names = ruleFolderNames();
  const unsorted = names[names.length - 1] || 'unsorted';
  if (!labels.includes(unsorted)) labels.push(unsorted);
  res.json({ ...photo, name: path.basename(photo.path), faces, labels, folderNames: names });
});

export const patchPhotosById = wrap(async (req, res) => {
  const label = cleanLabel(req.body?.label);
  const eventId = await movePhoto(await db(), int(req.params.id), label);
  res.json({ ok: true, event_id: eventId, label });
});

// move several photos at once. Body: { ids: [..], label }
export const postPhotosMove = wrap(async (req, res) => {
  const label = cleanLabel(req.body?.label);
  const ids = [...new Set((req.body?.ids || []).map(int).filter(Boolean))];
  if (!ids.length) throw new HttpError(400, 'Select some photos first');
  const pool = await db();
  for (const id of ids) await movePhoto(pool, id, label);
  res.json({ ok: true, moved: ids.length, label });
});

export const getPhotosByIdPreview = wrap((req, res) => sendPhotoFile(req, res, 'preview_path'));

// the upright 1600 px work copy (bigger than the preview; photo viewer). 404 if not made yet.
export const getPhotosByIdWork = wrap((req, res) => sendPhotoFile(req, res, 'work_path'));

export const getPhotosByIdOriginal = wrap(async (req, res) => {
  const { rows } = await (await db()).query('SELECT path, client_file FROM photos WHERE id = $1', [int(req.params.id)]);
  const ext = path.extname(rows[0]?.path || '').toLowerCase();
  if (!['.jpg', '.jpeg', '.png'].includes(ext)) {
    return sendPhotoFile(req, res, 'preview_path'); // RAW files: browsers can't show them
  }
  // the source (D:, a card, ...) may be gone: then its copy in Clients/<Client>/<Event>/
  return sendPhotoFile(req, res, rows[0] && !fs.existsSync(rows[0].path) && rows[0].client_file ? 'client_file' : 'path');
});

// show the original file in Explorer
// show the photo in Explorer: the original file, or (body { where: 'sorted' }) its file in Clients/<Client>/<Event>/
export const postPhotosByIdReveal = wrap(async (req, res) => {
  const { rows } = await (await db()).query(`
    SELECT p.id, p.path, p.client_file FROM photos p WHERE p.id = $1`, [int(req.params.id)]);
  const photo = rows[0];
  if (!photo) throw new HttpError(404, 'Photo not found');
  if (req.body?.where === 'sorted') {
    // its file in Clients/<Client>/<Event>/
    if (!photo.client_file || !fs.existsSync(photo.client_file)) throw new HttpError(404, 'The photo is not in the client folder yet. Click "Update client folder" on the client page.');
    reveal(photo.client_file, true);
    return res.json({ ok: true });
  }
  if (!fs.existsSync(photo.path)) {
    if (photo.client_file && fs.existsSync(photo.client_file)) { reveal(photo.client_file, true); return res.json({ ok: true, inClientFolder: true }); }
    throw new HttpError(404, `File not found: ${photo.path}`);
  }
  reveal(photo.path, true);
  res.json({ ok: true });
});
