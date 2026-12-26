// Similar photos and "Keep all best photos": request handlers (the routes are in routes/similar.js).
import fs from 'node:fs';
import path from 'node:path';
import { db, transaction } from '../config/db.js';
import { SIMILAR_BACKUP_DIR } from '../config/paths.js';
import { photoSnapshot } from '../models/backups.js';
import { bestOfGroup, groupsLeft, keepPlan, movePlanDetails, similarPhotos } from '../models/similar.js';
import { moveError, moveFile, removeLinksOf } from '../services/files.js';
import { HttpError, int, plural, wrap } from '../services/http.js';
import { job } from '../services/jobs.js';

export const getSimilar = wrap(async (req, res) => {
  res.json(await similarPhotos(await db(), int(req.query.client)));
});

// Best photos of a group. Body:
//   { id }               "Make best": this photo is the only best one of its group
//   { id, also: true }   "Also best": one more best photo (the ones already best stay best)
//   { id, also: false }  "Not best": no longer one of the best (a group always keeps at least one)
//   { id, auto: true }   "Use score instead": forget the choices, the highest score decides
export const postSimilarBest = wrap(async (req, res) => {
  const id = req.body?.id;
  if (!Number.isInteger(id) || id < 1) throw new HttpError(400, 'Pick a photo');
  const pool = await db();
  const group = (await pool.query('SELECT similar_group FROM photos WHERE id = $1', [id])).rows[0]?.similar_group;
  if (group === undefined || group === null) throw new HttpError(404, 'This photo is not in a group of similar photos');
  const also = req.body.also;
  if (also === true || also === false) {
    await transaction(async (conn) => {
      // the best ones now: the picked photos, else the highest score (same order as similarPhotos)
      const members = (await conn.query(`
        SELECT id, picked_best FROM photos WHERE similar_group = $1 AND preview_path IS NOT NULL
        ORDER BY picked_best DESC, best_score DESC NULLS LAST, file_size DESC NULLS LAST, id`, [group])).rows;
      const picked = members.filter((m) => m.picked_best).map((m) => m.id);
      const best = new Set(picked.length ? picked : members.slice(0, 1).map((m) => m.id));
      if (also) best.add(id);
      else if (best.size < 2 && best.has(id)) throw new HttpError(400, 'A group needs at least one best photo. Make another one best first.');
      else best.delete(id);
      await conn.query('UPDATE photos SET picked_best = (id = ANY($2::int[])) WHERE similar_group = $1', [group, [...best]]);
    });
    return res.json({ ok: true });
  }
  await pool.query('UPDATE photos SET picked_best = (id = $1 AND NOT $2::boolean) WHERE similar_group = $3',
    [id, req.body.auto === true, group]);
  res.json({ ok: true });
});

// before "Keep all best photos" asks: the numbers, files that cannot move, people left without a photo
export const getSimilarPlan = wrap(async (req, res) => {
  const pool = await db();
  const clientId = int(req.query.client);
  const { groups } = await similarPhotos(pool, clientId);
  const { keep, move } = keepPlan(groups);
  const inGroups = groups.reduce((n, g) => n + g.members.length, 0);
  res.json({
    groups: groups.length, inGroups, keep: keep.length, move: move.length, left: groupsLeft(groups),
    ...(await movePlanDetails(pool, clientId, move)),
  });
});

// "Select all best photos": the suggested best photo of every group without a choice is accepted
export const postSimilarAccept = wrap(async (req, res) => {
  const pool = await db();
  const { groups } = await similarPhotos(pool, int(req.body?.client));
  const ids = groups.filter((g) => !g.members.some((m) => m.picked_best)).flatMap(bestOfGroup).map((m) => m.id);
  if (ids.length) await pool.query('UPDATE photos SET picked_best = true WHERE id = ANY($1::int[])', [ids]);
  res.json({ ok: true, accepted: ids.length });
});

// "Keep all best photos". Body: { client, count, confirm: true }. Only when every group has a best
// photo the user chose or accepted. count = the number of photos to move that the user confirmed:
// if the groups changed since, nothing is moved. A file that cannot be moved stays where it is
// and is named in "skipped".
export const postSimilarBackup = wrap(async (req, res) => {
  const clientId = int(req.body?.client);
  if (req.body?.confirm !== true) throw new HttpError(400, 'Confirm before moving photos');
  const pool = await db();
  const client = (await pool.query('SELECT id, name FROM clients WHERE id = $1', [clientId])).rows[0];
  if (!client) throw new HttpError(404, 'Client not found');
  if (job.running && (job.clientId === null || job.clientId === clientId)) {
    throw new HttpError(409, `Wait for "${job.title}" to finish first`);
  }
  const { groups } = await similarPhotos(pool, clientId);
  const left = groupsLeft(groups);
  if (left) throw new HttpError(400, `${plural(left, 'group')} still ${left === 1 ? 'has' : 'have'} no best photo selected`);
  const { move: rest } = keepPlan(groups);
  if (!rest.length) throw new HttpError(400, 'Nothing to move: every photo in the groups is a best photo');
  if (int(req.body.count) !== rest.length) {
    throw new HttpError(409, `The groups changed (${rest.length} photos now, ${req.body.count} confirmed). Reload the page and try again.`);
  }

  fs.mkdirSync(SIMILAR_BACKUP_DIR, { recursive: true });
  const moved = [];
  const skipped = [];
  for (const m of rest) {
    const photo = (await pool.query('SELECT id, path, file_size, taken_at, similar_group FROM photos WHERE id = $1', [m.id])).rows[0];
    if (!photo) continue;
    const companions = (await pool.query('SELECT path FROM photo_companions WHERE photo_id = $1', [m.id])).rows
      .map((c) => ({ original: c.path, backup: path.join(SIMILAR_BACKUP_DIR, `${m.id}_${path.basename(c.path)}`) }))
      .filter((c) => fs.existsSync(c.original));
    const dest = path.join(SIMILAR_BACKUP_DIR, `${m.id}_${path.basename(photo.path)}`);
    const done = []; // [from, to] of files already moved, to undo on failure
    const conn = await pool.connect();
    try {
      if (!fs.existsSync(photo.path)) {
        const drive = /^[A-Za-z]:/.test(photo.path) ? photo.path.slice(0, 2).toUpperCase() : null;
        throw new Error(drive && !fs.existsSync(`${drive}\\`) ? `drive ${drive} is not connected`
          : !fs.existsSync(path.dirname(photo.path)) ? `folder ${path.dirname(photo.path)} does not exist` : 'file not found');
      }
      if ([dest, ...companions.map((c) => c.backup)].some((f) => fs.existsSync(f))) throw new Error('already a file with this name in backup/similar');
      await conn.query('BEGIN');
      await conn.query(`
        INSERT INTO similar_backups (client_id, photo_id, group_id, original_path, backup_path, file_size, taken_at, companions, snapshot)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)`, [clientId, photo.id, photo.similar_group, photo.path, dest, photo.file_size,
        photo.taken_at, JSON.stringify(companions), await photoSnapshot(conn, photo.id)]);
      await conn.query('DELETE FROM photos WHERE id = $1', [photo.id]); // faces, companions, ... cascade (kept in the snapshot)
      moveFile(photo.path, dest);
      done.push([photo.path, dest]);
      for (const c of companions) {
        moveFile(c.original, c.backup);
        done.push([c.original, c.backup]);
      }
      await conn.query('COMMIT');
      moved.push({ id: photo.id, path: photo.path, client_id: clientId, backup: dest });
    } catch (e) {
      await conn.query('ROLLBACK').catch(() => {});
      for (const [from, to] of done.reverse()) moveFile(to, from); // put the files back
      skipped.push({ id: photo.id, name: path.basename(photo.path), path: photo.path, reason: moveError(e) });
    } finally {
      conn.release();
    }
  }
  await removeLinksOf(pool, moved);
  const backup = (await pool.query('SELECT count(*)::int AS n FROM similar_backups WHERE client_id = $1', [clientId])).rows[0].n;
  res.json({ ok: !skipped.length, planned: rest.length, moved: moved.length, skipped, backup });
});
