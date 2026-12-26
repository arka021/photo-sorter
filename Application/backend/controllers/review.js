// Review: blurry photos and closed eyes: request handlers (the routes are in routes/review.js).
import fs from 'node:fs';
import path from 'node:path';
import { db } from '../config/db.js';
import { REVIEW_BACKUP_DIR } from '../config/paths.js';
import { photoSnapshot } from '../models/backups.js';
import { KEEP_COLUMN, reviewRequest } from '../models/review.js';
import { moveError, moveFile, removeLinksOf } from '../services/files.js';
import { HttpError, int, wrap } from '../services/http.js';
import { job } from '../services/jobs.js';

// Every checked photo with its scores. The page applies the thresholds itself, so moving a
// slider is instant. blink = the most closed eye of any main face (0 open, 1 closed).
export const getReview = wrap(async (req, res) => {
  const client = int(req.query.client);
  const pool = await db();
  const { rows } = await pool.query(`
    SELECT p.id, p.path, p.client_id, c.name AS client_name, p.blur_score, p.blur_source,
           p.keep_blurry, p.keep_eyes,
           max(greatest(f.blink_left, f.blink_right)) AS blink,
           (count(*) FILTER (WHERE f.eye_status = 'unreadable'))::int AS unreadable
    FROM photos p LEFT JOIN clients c ON c.id = p.client_id LEFT JOIN faces f ON f.photo_id = p.id
    WHERE p.quality_checked_at IS NOT NULL AND ($1::int IS NULL OR p.client_id = $1)
    GROUP BY p.id, c.name ORDER BY p.id`, [client]);
  const unchecked = (await pool.query(`
    SELECT count(*)::int AS n FROM photos
    WHERE quality_checked_at IS NULL AND ($1::int IS NULL OR client_id = $1)`, [client])).rows[0].n;
  res.json({ unchecked, photos: rows.map(({ path: file, ...p }) => ({ ...p, name: path.basename(file) })) });
});

// "Keep": the result was wrong. Body: { tab, ids, keep } (keep: false undoes it).
export const postReviewKeep = wrap(async (req, res) => {
  const { tab, ids } = reviewRequest(req.body);
  const { rowCount } = await (await db()).query(
    `UPDATE photos SET ${KEEP_COLUMN[tab]} = $1 WHERE id = ANY($2::int[])`, [req.body.keep !== false, ids]);
  res.json({ ok: true, updated: rowCount });
});

// Move photos to review_backup/. Nothing is ever deleted: the file is moved unchanged and
// review_backups remembers where it came from. Body: { tab, ids, confirm: true }; the page
// only sends confirm after the user said yes.
export const postReviewMove = wrap(async (req, res) => {
  const { tab, ids } = reviewRequest(req.body);
  if (req.body.confirm !== true) throw new HttpError(400, 'Confirm before moving photos');
  const pool = await db();
  const photos = (await pool.query(
    'SELECT id, path, preview_path, file_size, client_id FROM photos WHERE id = ANY($1::int[]) ORDER BY id', [ids])).rows;
  if (!photos.length) throw new HttpError(404, 'These photos were already moved');
  // a job without a client id works on every client
  if (job.running && (job.clientId === null || photos.some((p) => p.client_id === job.clientId))) {
    throw new HttpError(409, `Wait for "${job.title}" to finish first`);
  }

  fs.mkdirSync(REVIEW_BACKUP_DIR, { recursive: true });
  const moved = [];
  const skipped = [];
  const gone = [];
  for (const p of photos) {
    const name = path.basename(p.path);
    const dest = path.join(REVIEW_BACKUP_DIR, `${p.id}_${name}`);
    const conn = await pool.connect();
    let fileMoved = false;
    try {
      if (!fs.existsSync(p.path)) throw new Error('file not found');
      if (fs.existsSync(dest)) throw new Error('a file with this name is already in review_backup');
      await conn.query('BEGIN');
      await conn.query(
        'INSERT INTO review_backups (client_id, original_path, backup_path, file_size, reason, photo_id, snapshot) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        [p.client_id, p.path, dest, p.file_size, tab, p.id, await photoSnapshot(conn, p.id)],
      );
      await conn.query('DELETE FROM photos WHERE id = $1', [p.id]); // only the database row; faces cascade
      moveFile(p.path, dest);
      fileMoved = true;
      await conn.query('COMMIT');
    } catch (e) {
      await conn.query('ROLLBACK').catch(() => {});
      if (fileMoved) moveFile(dest, p.path); // the database did not save it: put the photo back
      skipped.push(`${name}: ${moveError(e)}`);
      continue;
    } finally {
      conn.release();
    }
    moved.push(p.id);
    gone.push({ id: p.id, path: p.path, client_id: p.client_id, backup: dest }); // its preview stays for the Backup tab
  }
  await removeLinksOf(pool, gone);
  res.json({ ok: !skipped.length, moved, skipped });
});
