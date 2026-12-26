// Clients and their events: request handlers (the routes are in routes/clients.js).
import fs from 'node:fs';
import { db } from '../config/db.js';
import { DUP_GROUPS_OF_CLIENT, blurrySql } from '../models/clients.js';
import { cleanLabel, ruleFolderNames } from '../models/folders.js';
import { reveal, toDate } from '../services/files.js';
import { HttpError, int, wrap } from '../services/http.js';
import { job } from '../services/jobs.js';
import { clientDirOf } from '../services/clientFolders.js';
import { syncClientFolder } from '../services/clientFolders.js';

export const getClients = wrap(async (_req, res) => {
  const { rows } = await (await db()).query(`
    SELECT c.id, c.name, c.created_at,
           (SELECT count(*) FROM photos p WHERE p.client_id = c.id)::int AS photos,
           (SELECT count(*) FROM events e WHERE e.client_id = c.id)::int AS events,
           (SELECT count(*) FROM duplicate_backups b WHERE b.client_id = c.id)::int AS backups,
           ${DUP_GROUPS_OF_CLIENT} AS dup_groups,
           (SELECT array_agg(id) FROM (SELECT p.id FROM photos p
              WHERE p.client_id = c.id AND p.preview_path IS NOT NULL
              ORDER BY md5(p.id::text) LIMIT 3) s) AS covers
           , c.folder
    FROM clients c ORDER BY c.id DESC`);
  res.json(rows.map((c) => ({ ...c, covers: c.covers || [], exported: !!c.folder && fs.existsSync(clientDirOf(c.folder)) })));
});

export const getClientsById = wrap(async (req, res) => {
  const pool = await db();
  const id = int(req.params.id);
  const client = (await pool.query(`
    SELECT c.id, c.name, c.created_at, c.folder,
           (SELECT count(*) FROM photos p WHERE p.client_id = c.id)::int AS photos,
           (SELECT count(*) FROM duplicate_backups b WHERE b.client_id = c.id)::int AS backups,
           (SELECT count(*) FROM review_backups b WHERE b.client_id = c.id)::int AS review_backups,
           (SELECT count(*) FROM similar_backups b WHERE b.client_id = c.id)::int AS similar_backups,
           (SELECT count(*) FROM albums a WHERE a.client_id = c.id)::int AS albums,
           EXISTS (SELECT 1 FROM best_groups g WHERE g.client_id = c.id) AS best_group,
           ${DUP_GROUPS_OF_CLIENT} AS dup_groups,
           (SELECT count(DISTINCT f.person_cluster) FROM faces f JOIN photos p ON p.id = f.photo_id
             WHERE p.client_id = c.id)::int AS people
    FROM clients c WHERE c.id = $1`, [id])).rows[0];
  if (!client) throw new HttpError(404, 'Client not found');
  const events = (await pool.query(`
    SELECT e.id, e.label, e.started_at, e.ended_at,
           (SELECT count(*) FROM photos p WHERE p.event_id = e.id AND NOT ${blurrySql(req, 'p')})::int AS photos,
           (SELECT array_agg(id) FROM (SELECT p2.id FROM photos p2
              WHERE p2.event_id = e.id AND p2.preview_path IS NOT NULL AND NOT ${blurrySql(req, 'p2')}
              ORDER BY p2.taken_at, p2.id LIMIT 6) s) AS samples
    FROM events e WHERE e.client_id = $1 ORDER BY e.started_at`, [id])).rows;
  const noEvent = (await pool.query(`
    SELECT count(*)::int AS photos,
           (SELECT array_agg(id) FROM (SELECT p2.id FROM photos p2
              WHERE p2.client_id = $1 AND p2.event_id IS NULL AND p2.preview_path IS NOT NULL AND NOT ${blurrySql(req, 'p2')}
              ORDER BY p2.id LIMIT 6) s) AS samples
    FROM photos p WHERE p.client_id = $1 AND p.event_id IS NULL AND NOT ${blurrySql(req, 'p')}`, [id])).rows[0];
  res.json({
    ...client,
    exported: !!client.folder && fs.existsSync(clientDirOf(client.folder)),
    sortedPath: clientDirOf(client.folder), // Clients/<Client>/
    clientPath: clientDirOf(client.folder),
    events: events.filter((e) => e.photos > 0).map((e) => ({ ...e, samples: e.samples || [] })),
    noEvent: { ...noEvent, samples: noEvent.samples || [] },
  });
});

// Delete a client and everything the pipeline made for it.
// Original photos are NOT touched: only database rows, previews. The client's folder in Clients/ is kept.
// Its folder in Clients/ stays on disk (it may hold the only copy of some photos).
export const deleteClientsById = wrap(async (req, res) => {
  const id = int(req.params.id);
  if (job.running && (job.clientId === id || job.kind !== 'import')) {
    throw new HttpError(409, `Wait for "${job.title}" to finish first`);
  }
  const pool = await db();
  const client = (await pool.query('SELECT id, name, folder FROM clients WHERE id = $1', [id])).rows[0];
  if (!client) throw new HttpError(404, 'Client not found');

  const conn = await pool.connect();
  let previews = [];
  let photos = 0;
  try {
    await conn.query('BEGIN');
    const rows = (await conn.query('SELECT preview_path, work_path FROM photos WHERE client_id = $1', [id])).rows;
    previews = rows.flatMap((r) => [r.preview_path, r.work_path]).filter(Boolean); // previews/ and work/
    photos = rows.length;
    await conn.query('DELETE FROM photos WHERE client_id = $1', [id]); // faces + duplicates cascade
    await conn.query('DELETE FROM events WHERE client_id = $1', [id]);
    await conn.query('DELETE FROM clients WHERE id = $1', [id]); // duplicate_backups cascade
    await conn.query(`DELETE FROM people WHERE cluster NOT IN (SELECT DISTINCT person_cluster FROM faces WHERE person_cluster IS NOT NULL)
                      AND cluster NOT IN (SELECT cluster FROM backed_up_clusters)`); // names of people only in a backup stay
    await conn.query('COMMIT');
  } catch (e) {
    await conn.query('ROLLBACK');
    throw e;
  } finally {
    conn.release();
  }

  // files made by the pipeline for this client
  for (const p of previews) fs.rmSync(p, { force: true });
  // Clients/<Client>/ stays on disk: it can hold the only copy of photos whose source is gone
  // (and the Backup folder). It is not reused for another client with the same name.
  const folderKept = client.folder && fs.existsSync(clientDirOf(client.folder)) ? clientDirOf(client.folder) : null;
  // a finished import of this client is no longer shown (its photos are gone)
  if (!job.running && job.clientId === id) Object.assign(job, { importId: null, status: null, clientId: null, summary: null });
  res.json({ ok: true, name: client.name, photos, previews: previews.length, sortedRemoved: false, folderKept });
});

export const postClientsByIdReveal = wrap(async (req, res) => {
  const client = (await (await db()).query('SELECT folder FROM clients WHERE id = $1', [int(req.params.id)])).rows[0];
  if (!client) throw new HttpError(404, 'Client not found');
  const dir = clientDirOf(client.folder);
  if (!dir || !fs.existsSync(dir)) throw new HttpError(404, 'The client folder is not built yet. Click "Update client folder".');
  reveal(dir);
  res.json({ ok: true });
});

export const getEventsById = wrap(async (req, res) => {
  const { rows } = await (await db()).query(`
    SELECT e.id, e.label, e.started_at, e.ended_at, e.client_id, c.name AS client_name,
           (SELECT count(*) FROM photos p WHERE p.event_id = e.id AND NOT ${blurrySql(req, 'p')})::int AS photos,
           (SELECT count(*) FROM photos p WHERE p.event_id = e.id AND ${blurrySql(req, 'p')})::int AS hidden
    FROM events e LEFT JOIN clients c ON c.id = e.client_id WHERE e.id = $1`, [int(req.params.id)]);
  if (!rows[0]) throw new HttpError(404, 'Event not found');
  res.json(rows[0]);
});

// rename a folder. No two folders of a client may share a name (same rule as rebuild_folders()
// in ai/classify_events.py): different days get different names, e.g. "marriage/wedding 14 dec".
// A name typed here is kept when the folders are sorted again (events.label_manual).
export const patchEventsById = wrap(async (req, res) => {
  const id = int(req.params.id);
  const label = String(req.body?.label ?? '').trim() ? cleanLabel(req.body.label) : null;
  const pool = await db();
  const event = (await pool.query('SELECT client_id, started_at FROM events WHERE id = $1', [id])).rows[0];
  if (!event) throw new HttpError(404, 'Event not found');
  if (label) {
    const other = (await pool.query(
      'SELECT 1 FROM events WHERE client_id IS NOT DISTINCT FROM $1 AND label = $2 AND id <> $3 LIMIT 1',
      [event.client_id, label, id],
    )).rows[0];
    if (other) {
      const day = toDate(event.started_at);
      const base = label.replace(/ \d{1,2} [a-z]{3}( \d+)?$/, ''); // "biday 14 dec" -> "biday"
      const hint = day ? ` For example "${base} ${day.getDate()} ${day.toLocaleString('en', { month: 'short' }).toLowerCase()}".` : '';
      throw new HttpError(409, `Another folder is already named "${label}". Give this one a different name.${hint}`);
    }
  }
  await pool.query('UPDATE events SET label = $1, label_manual = $2 WHERE id = $3', [label, !!label, id]);
  syncClientFolder(event.client_id); // the event folder in Clients/<Client>/ gets the new name
  res.json({ ok: true, label });
});

// every folder name ai/folder_rules.json can give, for the rename list
export const getFolderNames = (_req, res) => res.json(ruleFolderNames());
