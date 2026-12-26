// Backups (Similar, Duplicates, Review): saving a photo's snapshot and putting it back.
import fs from 'node:fs';
import { hasGuestMatches } from '../config/db.js';
import path from 'node:path';
import { BACKUP_SUB, backupDirOf, fileProblem, freeName } from '../services/clientFolders.js';
import { moveError, moveFile } from '../services/files.js';
import { HttpError } from '../services/http.js';

// Move one photo (and its RAW files) from its event folder to Clients/<Client>/Backup/<Similar|
// Duplicate|Blur>/: save its backup row (insert(conn, { snapshot, dest, companions, photo })), take
// it out of the app (faces, ... cascade; kept in the snapshot), move the files inside Clients/.
// The source file is not touched. All or nothing: on failure the files go back.
// Returns { photo, dest } or { photo, error }.
export async function moveToBackup(pool, photoId, kind, insert) {
  const photo = (await pool.query(`
    SELECT p.id, p.path, p.client_id, p.client_file, p.file_size, p.taken_at, p.similar_group, c.folder
    FROM photos p JOIN clients c ON c.id = p.client_id WHERE p.id = $1`, [photoId])).rows[0];
  if (!photo) return { photo: { id: photoId, path: '' }, error: 'already moved' };
  const problem = fileProblem(photo) || (photo.folder ? null : 'the client has no folder yet: click "Update client folder"');
  if (problem) return { photo, error: problem };
  const dir = backupDirOf(photo.folder, kind);
  fs.mkdirSync(dir, { recursive: true });
  const taken = new Set();
  const dest = freeName(dir, path.basename(photo.client_file), taken);
  const companions = (await pool.query('SELECT client_file FROM photo_companions WHERE photo_id = $1 AND client_file IS NOT NULL', [photoId])).rows
    .filter((c) => fs.existsSync(c.client_file))
    .map((c) => ({ original: c.client_file, backup: freeName(dir, path.basename(c.client_file), taken) }));
  const done = []; // [from, to] already moved, to undo on failure
  const conn = await pool.connect();
  try {
    await conn.query('BEGIN');
    await insert(conn, { snapshot: await photoSnapshot(conn, photoId), dest, companions, photo });
    await conn.query('DELETE FROM photos WHERE id = $1', [photoId]);
    for (const [from, to] of [[photo.client_file, dest], ...companions.map((c) => [c.original, c.backup])]) {
      moveFile(from, to);
      done.push([from, to]);
    }
    await conn.query('COMMIT');
    return { photo, dest };
  } catch (e) {
    await conn.query('ROLLBACK').catch(() => {});
    for (const [from, to] of done.reverse()) moveFile(to, from);
    return { photo, error: moveError(e) };
  } finally {
    conn.release();
  }
}

// A photo with everything that points to it, as it is now: the backup tables keep it so Restore
// can put it back with the same id and the same faces, so the same person numbers and names.
export async function photoSnapshot(conn, id) {
  const guests = await hasGuestMatches(conn);
  return (await conn.query(`SELECT jsonb_build_object(
    'photo', (SELECT to_jsonb(p) FROM photos p WHERE p.id = $1),
    'faces', (SELECT coalesce(jsonb_agg(to_jsonb(f)), '[]') FROM faces f WHERE f.photo_id = $1),
    'companions', (SELECT coalesce(jsonb_agg(to_jsonb(c)), '[]') FROM photo_companions c WHERE c.photo_id = $1),
    'album_photos', (SELECT coalesce(jsonb_agg(to_jsonb(a)), '[]') FROM album_photos a WHERE a.photo_id = $1),
    'album_covers', (SELECT coalesce(jsonb_agg(a.id), '[]') FROM albums a WHERE a.cover_photo_id = $1),
    'best_group_photos', (SELECT coalesce(jsonb_agg(to_jsonb(b)), '[]') FROM best_group_photos b WHERE b.photo_id = $1),
    'duplicates', (SELECT coalesce(jsonb_agg(to_jsonb(d)), '[]') FROM duplicates d WHERE d.photo_id = $1)
    ${guests ? ", 'guest_matches', (SELECT coalesce(jsonb_agg(to_jsonb(g)), '[]') FROM guest_matches g WHERE g.photo_id = $1)" : ''}
  ) AS s`, [id])).rows[0].s;
}

// put a snapshot back (photoSnapshot): same id, faces (person numbers), album places, ...
export async function restoreSnapshot(conn, snap, { duplicates = true, photo: photoChanges = {} } = {}) {
  const photo = { ...snap.photo, ...photoChanges };
  if (photo.event_id && !(await conn.query('SELECT 1 FROM events WHERE id = $1', [photo.event_id])).rowCount) {
    photo.event_id = null; // its folder was removed meanwhile
  }
  await conn.query('INSERT INTO photos SELECT * FROM jsonb_populate_record(NULL::photos, $1::jsonb)', [JSON.stringify(photo)]);
  await conn.query('INSERT INTO faces SELECT * FROM jsonb_populate_recordset(NULL::faces, $1::jsonb) ON CONFLICT DO NOTHING', [JSON.stringify(snap.faces || [])]);
  await conn.query('INSERT INTO photo_companions SELECT * FROM jsonb_populate_recordset(NULL::photo_companions, $1::jsonb) ON CONFLICT DO NOTHING', [JSON.stringify(snap.companions || [])]);
  await conn.query(`INSERT INTO album_photos SELECT * FROM jsonb_populate_recordset(NULL::album_photos, $1::jsonb) x
    WHERE EXISTS (SELECT 1 FROM albums a WHERE a.id = x.album_id) ON CONFLICT DO NOTHING`, [JSON.stringify(snap.album_photos || [])]);
  await conn.query('UPDATE albums SET cover_photo_id = $1 WHERE id = ANY($2::int[]) AND cover_photo_id IS NULL', [photo.id, snap.album_covers || []]);
  await conn.query(`INSERT INTO best_group_photos SELECT * FROM jsonb_populate_recordset(NULL::best_group_photos, $1::jsonb) x
    WHERE EXISTS (SELECT 1 FROM best_groups g WHERE g.client_id = x.client_id) ON CONFLICT DO NOTHING`, [JSON.stringify(snap.best_group_photos || [])]);
  if (duplicates) {
    await conn.query('INSERT INTO duplicates SELECT * FROM jsonb_populate_recordset(NULL::duplicates, $1::jsonb) ON CONFLICT DO NOTHING', [JSON.stringify(snap.duplicates || [])]);
  }
  if (snap.guest_matches?.length && await hasGuestMatches(conn)) {
    await conn.query(`INSERT INTO guest_matches SELECT * FROM jsonb_populate_recordset(NULL::guest_matches, $1::jsonb) x
      WHERE EXISTS (SELECT 1 FROM guest_visitors g WHERE g.id = x.guest_id) ON CONFLICT DO NOTHING`, [JSON.stringify(snap.guest_matches)]);
  }
  return photo;
}

// The three backup folders. Each keeps the photo's snapshot (photoSnapshot) for Restore; rows moved
// before snapshots existed (duplicates, review) have none: their file is there, Restore is not.
export const BACKUPS = {
  similar: { table: 'similar_backups', sub: BACKUP_SUB.similar },
  duplicates: { table: 'duplicate_backups', sub: BACKUP_SUB.duplicates },
  review: { table: 'review_backups', sub: BACKUP_SUB.review },
};

export const backupKind = (kind) => {
  if (!Object.hasOwn(BACKUPS, kind)) throw new HttpError(404, 'Unknown backup folder');
  return BACKUPS[kind];
};
