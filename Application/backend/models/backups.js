// Backups (Similar, Duplicates, Review): saving a photo's snapshot and putting it back.
import fs from 'node:fs';
import { hasGuestMatches } from '../config/db.js';
import { BACKUP_DIR, REVIEW_BACKUP_DIR, SIMILAR_BACKUP_DIR } from '../config/paths.js';
import { moveError, moveFile } from '../services/files.js';
import { HttpError } from '../services/http.js';

// Move one photo to a backup folder: save its backup row (insert(conn, snapshot)), take it out of
// the app (faces, ... cascade; kept in the snapshot), move the file. All or nothing: on failure the
// file is put back and the error is returned.
export async function backupOne(pool, photo, dest, insert) {
  const conn = await pool.connect();
  let fileMoved = false;
  try {
    if (fs.existsSync(dest)) throw new Error('a file with this name is already in the backup folder');
    await conn.query('BEGIN');
    await insert(conn, await photoSnapshot(conn, photo.id));
    await conn.query('DELETE FROM photos WHERE id = $1', [photo.id]);
    moveFile(photo.path, dest);
    fileMoved = true;
    await conn.query('COMMIT');
    return null;
  } catch (e) {
    await conn.query('ROLLBACK').catch(() => {});
    if (fileMoved) moveFile(dest, photo.path);
    return moveError(e);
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
  similar: { table: 'similar_backups', dir: SIMILAR_BACKUP_DIR },
  duplicates: { table: 'duplicate_backups', dir: BACKUP_DIR },
  review: { table: 'review_backups', dir: REVIEW_BACKUP_DIR },
};

export const backupKind = (kind) => {
  if (!Object.hasOwn(BACKUPS, kind)) throw new HttpError(404, 'Unknown backup folder');
  return BACKUPS[kind];
};
