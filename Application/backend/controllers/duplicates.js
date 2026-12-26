// Duplicate groups and resolving them: request handlers (the routes are in routes/duplicates.js).

import path from 'node:path';
import { db } from '../config/db.js';


import { toDate } from '../services/files.js';
import { HttpError, int, wrap } from '../services/http.js';
import { job } from '../services/jobs.js';
import { moveToBackup } from '../models/backups.js';
import { syncClientFolder } from '../services/clientFolders.js';

export const getDuplicates = wrap(async (req, res) => {
  const client = int(req.query.client);
  const { rows } = await (await db()).query(`
    SELECT d.group_id, p.id, p.path, p.file_size, p.width, p.height, p.taken_at, p.sha256, p.client_id
    FROM duplicates d JOIN photos p ON p.id = d.photo_id
    WHERE $1::int IS NULL OR d.group_id IN (
      SELECT d2.group_id FROM duplicates d2 JOIN photos p2 ON p2.id = d2.photo_id WHERE p2.client_id = $1)
    ORDER BY d.group_id, p.file_size DESC NULLS LAST, p.id`, [client]);
  const groups = new Map();
  for (const r of rows) {
    if (!groups.has(r.group_id)) groups.set(r.group_id, []);
    groups.get(r.group_id).push({ ...r, name: path.basename(r.path) });
  }
  // a group left with one photo (the others already moved to backup) is no longer a duplicate
  res.json([...groups].filter(([, members]) => members.length > 1).map(([group_id, members]) => {
    const times = members.map((m) => toDate(m.taken_at)?.getTime()).filter((t) => Number.isFinite(t));
    return {
      group_id,
      exact: new Set(members.map((m) => m.sha256)).size === 1,
      seconds_apart: times.length === members.length ? (Math.max(...times) - Math.min(...times)) / 1000 : null,
      members, // members[0] is the largest file: kept unless the user picks another
    };
  }));
});

// Review one duplicate group: keep the ticked photos (body { keep: id | [ids] }) and move the
// others to duplicates_backup/, or keep them all ({ keep: 'all' }: the group is just dismissed).
export const postDuplicatesByGroupResolve = wrap(async (req, res) => {
  const group = int(req.params.group);
  const pool = await db();
  const members = (await pool.query(`
    SELECT p.id, p.path, p.preview_path, p.work_path, p.file_size, p.client_id
    FROM duplicates d JOIN photos p ON p.id = d.photo_id WHERE d.group_id = $1`, [group])).rows;
  if (members.length < 2) throw new HttpError(404, 'This group was already reviewed');
  if (job.running && members.some((m) => m.client_id === job.clientId)) {
    throw new HttpError(409, `Wait for "${job.title}" to finish first`);
  }

  const keep = req.body?.keep;
  const keepIds = keep === 'all' ? members.map((m) => m.id) : (Array.isArray(keep) ? keep : [keep]).map(int);
  if (!keepIds.length || !keepIds.every((id) => members.some((m) => m.id === id))) {
    throw new HttpError(400, 'Tick at least one photo to keep');
  }
  if (members.every((m) => keepIds.includes(m.id))) {
    await pool.query('DELETE FROM duplicates WHERE group_id = $1', [group]);
    return res.json({ ok: true, moved: 0 });
  }

  const { moved, skipped } = await moveDuplicates(pool, group, members, keepIds);
  res.json({ ok: !skipped.length, moved, skipped, error: skipped.length ? `Could not move: ${skipped.join('; ')}` : undefined });
});

// Move the members of one duplicate group that are not in keepIds from Clients/<Client>/<Event>/ to
// Clients/<Client>/Backup/Duplicate/; the row, faces, ... are kept in duplicate_backups.snapshot
// (Restore on the Backup tab). Used by the Duplicates tab and by Settings > "Move all duplicates".
export async function moveDuplicates(pool, group, members, keepIds) {
  let moved = 0;
  const skipped = [];
  for (const m of members) {
    if (keepIds.includes(m.id)) continue;
    const r = await moveToBackup(pool, m.id, 'duplicates', (conn, { snapshot, dest, companions, photo }) => conn.query(
      'INSERT INTO duplicate_backups (client_id, original_path, backup_path, file_size, photo_id, snapshot, companions) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)',
      [photo.client_id, photo.path, dest, photo.file_size, photo.id, snapshot, JSON.stringify(companions)]));
    if (r.error) { skipped.push(`${path.basename(m.path)}: ${r.error}`); continue; }
    moved++;
  }
  for (const id of new Set(members.map((m) => m.client_id))) syncClientFolder(id);
  if (!skipped.length) await pool.query('DELETE FROM duplicates WHERE group_id = $1', [group]);
  return { moved, skipped };
}

// Settings > "Move all duplicates to backup" with Apply: every group keeps its largest file.
export async function moveAllDuplicates() {
  const pool = await db();
  const rows = (await pool.query(`
    SELECT d.group_id, p.id, p.path, p.client_id
    FROM duplicates d JOIN photos p ON p.id = d.photo_id
    ORDER BY d.group_id, p.file_size DESC NULLS LAST, p.id`)).rows;
  const groups = new Map();
  for (const r of rows) groups.set(r.group_id, [...(groups.get(r.group_id) || []), r]);
  let moved = 0;
  const skipped = [];
  for (const [group, members] of groups) {
    if (members.length < 2) continue;
    const r = await moveDuplicates(pool, group, members, [members[0].id]);
    moved += r.moved;
    skipped.push(...r.skipped);
  }
  return { moved, skipped };
}
