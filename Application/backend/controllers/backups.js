// Backup tab: Similar, Duplicates, Blurry / eyes, and Restore: request handlers (the routes are in routes/backups.js).
import fs from 'node:fs';
import path from 'node:path';
import { db, transaction } from '../config/db.js';

import { BACKUPS, backupKind, restoreSnapshot } from '../models/backups.js';
import { moveFile, reveal } from '../services/files.js';
import { HttpError, int, wrap } from '../services/http.js';
import { job } from '../services/jobs.js';
import { backupDirOf } from '../services/clientFolders.js';
import { syncClientFolder } from '../services/clientFolders.js';

// Backup tab: { similar: [{ group_id, items }], duplicates: [items], review: [items], folders }
// similar is group by group; everything in capture-time order
export const getClientsByIdBackups = wrap(async (req, res) => {
  const pool = await db();
  const clientId = int(req.params.id);
  const { rows } = await pool.query(`
    SELECT id, photo_id, group_id, original_path, backup_path, file_size, taken_at, moved_at,
           jsonb_array_length(companions) AS companions, true AS restorable
    FROM similar_backups WHERE client_id = $1
    ORDER BY taken_at NULLS LAST, id`, [clientId]);
  const groups = new Map();
  for (const r of rows) {
    const key = r.group_id ?? `single-${r.id}`;
    if (!groups.has(key)) groups.set(key, { group_id: r.group_id, items: [] });
    groups.get(key).items.push({ ...r, name: path.basename(r.original_path), exists: fs.existsSync(r.backup_path) });
  }
  const others = async (table, extra = '') => (await pool.query(`
    SELECT id, photo_id, original_path, backup_path, file_size, moved_at, (snapshot->'photo'->>'taken_at')::timestamp AS taken_at,
           0 AS companions, snapshot IS NOT NULL AS restorable ${extra}
    FROM ${table} WHERE client_id = $1 ORDER BY taken_at NULLS LAST, id`, [clientId])).rows
    .map((r) => ({ ...r, name: path.basename(r.original_path), exists: fs.existsSync(r.backup_path) }));
  const folder = (await pool.query('SELECT folder FROM clients WHERE id = $1', [clientId])).rows[0]?.folder;
  res.json({
    folder: folder ? backupDirOf(folder, 'similar') : null,
    folders: Object.fromEntries(Object.keys(BACKUPS).map((k) => [k, folder ? backupDirOf(folder, k) : null])),
    similar: [...groups.values()],
    duplicates: await others('duplicate_backups'),
    review: await others('review_backups', ', reason'),
  });
});

export const postBackupsByKindReveal = wrap(async (req, res) => {
  backupKind(req.params.kind);
  const folder = (await (await db()).query('SELECT folder FROM clients WHERE id = $1', [int(req.body?.client)])).rows[0]?.folder;
  if (!folder) throw new HttpError(404, 'This client has no folder yet');
  const dir = backupDirOf(folder, req.params.kind);
  fs.mkdirSync(dir, { recursive: true });
  reveal(dir);
  res.json({ ok: true });
});

// the preview the photo had (kept on disk when it was moved)
export const getBackupsByKindByIdPreview = wrap(async (req, res) => {
  const { table } = backupKind(req.params.kind);
  const { rows } = await (await db()).query(`SELECT snapshot->'photo'->>'preview_path' AS file FROM ${table} WHERE id = $1`, [int(req.params.id)]);
  const file = rows[0]?.file;
  if (!file || !fs.existsSync(file)) return res.status(404).end();
  res.set('Cache-Control', 'private, max-age=3600');
  res.sendFile(path.resolve(file));
});

// Restore: the file (and RAW companions) go back to their original place, and the photo comes
// back into the app with the same id, its faces (so the same person number and name), folder,
// similar group, album places, ...
export const postBackupsByKindByIdRestore = wrap(async (req, res) => {
  const kind = req.params.kind;
  const { table, sub } = backupKind(kind);
  const pool = await db();
  const b = (await pool.query(`SELECT * FROM ${table} WHERE id = $1`, [int(req.params.id)])).rows[0];
  if (!b) throw new HttpError(404, 'This photo was already restored');
  if (!b.snapshot) {
    throw new HttpError(409, `This photo was moved before Restore existed for this folder. The file is at ${b.backup_path}; import it again to bring it back.`);
  }
  if (job.running && (job.clientId === null || job.clientId === b.client_id)) {
    throw new HttpError(409, `Wait for "${job.title}" to finish first`);
  }
  // back to its event folder in Clients/ (where it was); photos moved before Clients/ existed go back to their source place
  const back = b.snapshot.photo?.client_file || b.original_path;
  const files = [[b.backup_path, back], ...(b.companions || []).map((c) => [c.backup, c.original])];
  if (!fs.existsSync(b.backup_path)) throw new HttpError(404, `The file is no longer in Backup/${sub}: ${b.backup_path}`);
  const taken = files.find(([, to]) => fs.existsSync(to));
  if (taken) throw new HttpError(409, `There is already a file at ${taken[1]}. Move it away first.`);
  if ((await pool.query('SELECT 1 FROM photos WHERE path = $1', [b.original_path])).rowCount) {
    throw new HttpError(409, 'This photo was imported again, so it is already in the app.');
  }
  const done = [];
  let photo;
  await transaction(async (conn) => {
    // similar: not a chosen best photo any more; duplicates: the group was reviewed, so no group row
    photo = await restoreSnapshot(conn, b.snapshot, {
      duplicates: kind !== 'duplicates',
      photo: kind === 'similar' ? { picked_best: false } : {},
    });
    await conn.query(`DELETE FROM ${table} WHERE id = $1`, [b.id]);
    try {
      for (const [from, to] of files) {
        if (!fs.existsSync(from)) continue; // a RAW companion that went missing
        fs.mkdirSync(path.dirname(to), { recursive: true });
        moveFile(from, to);
        done.push([from, to]);
      }
    } catch (e) {
      for (const [from, to] of done.reverse()) moveFile(to, from);
      throw new HttpError(500, `Could not move the file back: ${e.message}`);
    }
  });
  syncClientFolder(b.client_id); // its People links again; a renamed event folder gets it
  res.json({ ok: true, photo_id: photo.id, path: back });
});
