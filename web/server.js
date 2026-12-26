// Photo Sorter web app (Node.js + React): an Express server on top of the same PostgreSQL
// database the Python pipeline (../ai) writes to.
//  - JSON API for clients, events, photos, people and duplicate groups
//  - serves preview images (and originals for JPG/PNG)
//  - runs the pipeline as Python child processes: a one-click "import" (all steps for one
//    client), "export" (build the sorted folder), or single steps from Settings
//  - streams job progress and log to the browser (Server-Sent Events)

import express from 'express';
import pg from 'pg';
import dotenv from 'dotenv';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
dotenv.config({ path: path.join(ROOT, '.env') });

const AI_DIR = path.join(ROOT, 'ai');
const SORTED_DIR = path.join(ROOT, 'sorted');
const BACKUP_DIR = path.join(ROOT, 'duplicates_backup');
const REVIEW_BACKUP_DIR = path.join(ROOT, 'review_backup'); // blurry / closed-eye photos the user moved away
const SIMILAR_BACKUP_DIR = path.join(ROOT, 'backup', 'similar'); // Backup > Similar: not the best of their group
const PREVIEW_DIR = path.join(ROOT, 'previews');
const REELS_DIR = path.join(ROOT, 'reels');
const ALBUMS_DIR = path.join(ROOT, 'albums'); // written by ai/export_album.py
const TEMPLATES_DIR = path.join(ROOT, 'templates');
const VENV_PY = process.platform === 'win32'
  ? path.join(AI_DIR, 'venv', 'Scripts', 'python.exe')
  : path.join(AI_DIR, 'venv', 'bin', 'python');
const PYTHON = process.env.PYTHON || (fs.existsSync(VENV_PY) ? VENV_PY : 'python');
const PORT = Number(process.env.WEB_PORT || 3000);
const HOST = process.env.WEB_HOST || '127.0.0.1'; // local only: this app can run scripts and open files

// keep TIMESTAMP columns as plain strings (no timezone shifting)
pg.types.setTypeParser(1114, (s) => s);
pg.types.setTypeParser(20, (s) => Number(s)); // bigint -> number (file sizes)

const pool = new pg.Pool({
  host: process.env.POSTGRES_HOST || 'localhost',
  port: Number(process.env.POSTGRES_PORT || 5432),
  database: process.env.POSTGRES_DB || 'photo_sorter',
  user: process.env.POSTGRES_USER || 'photo',
  password: process.env.POSTGRES_PASSWORD || 'change_me',
  connectionTimeoutMillis: 3000,
});
pool.on('error', (e) => console.error('db pool error:', e.message));

// Bring the database up to date once, on first use. Every statement in db/schema.sql is
// "IF NOT EXISTS", so existing data is never touched.
let schemaReady = null;
async function db() {
  schemaReady ??= pool.query(fs.readFileSync(path.join(ROOT, 'db', 'schema.sql'), 'utf8'));
  try {
    await schemaReady;
  } catch (e) {
    schemaReady = null; // e.g. the database was not started yet: try again next time
    throw e;
  }
  return pool;
}

const app = express();
app.use(express.json());
const CLIENT_DIST = path.join(ROOT, 'web', 'client', 'dist'); // React build (npm run build)
app.use(express.static(CLIENT_DIST));

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const wrap = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    const offline = ['ECONNREFUSED', 'ETIMEDOUT', '57P03', '3D000', '28P01'].includes(e.code);
    res.status(offline ? 503 : 500).json({ error: offline ? `Database unavailable: ${e.message}` : e.message });
  }
};
const int = (v) => (v === undefined || v === '' || v === null ? null : Number.parseInt(v, 10));

// same rule as safe_name() in ai/organize_photos.py, to find the client's sorted folder
const safeName = (text) => String(text).replace(/[<>:"/\\|?*]/g, '_').trim() || 'unknown';
const sortedDirOf = (name) => path.join(SORTED_DIR, safeName(name));
// a folder label is a path of one or two levels: "marriage/wedding" -> <client>/marriage/wedding
const folderParts = (label) => String(label || 'unlabeled').split('/').map((p) => p.trim()).filter(Boolean).map(safeName);
const folderDir = (clientDir, label) => path.join(clientDir, ...(folderParts(label).length ? folderParts(label) : ['unlabeled']));

// every folder name ai/folder_rules.json can give ("marriage/wedding", "birthday", ..., "unsorted"),
// read again when the file changes, so the folder lists match what classify_events.py makes
let folderRules = { mtime: 0, names: [] };
function ruleFolderNames() {
  const file = path.join(ROOT, 'ai', 'folder_rules.json');
  try {
    const mtime = fs.statSync(file).mtimeMs;
    if (mtime !== folderRules.mtime) {
      const rules = JSON.parse(fs.readFileSync(file, 'utf8'));
      const names = [];
      for (const [main, spec] of Object.entries(rules.categories || {})) {
        if (main.startsWith('_')) continue;
        const subs = Object.keys(spec.subs || {}).filter((k) => !k.startsWith('_'));
        if (subs.length) names.push(...subs.map((s) => `${main}/${s}`), `${main}/${rules.others || 'others'}`);
        else names.push(main);
      }
      names.push(rules.unsorted || 'unsorted');
      folderRules = { mtime, names };
    }
  } catch { /* no rules file: just the client's own folders */ }
  return folderRules.names;
}
const insideSorted = (dir) => path.dirname(dir) === SORTED_DIR;
const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

// open a file or folder in Explorer (Finder / file manager elsewhere). Local app only.
function reveal(target, select = false) {
  target = path.resolve(target); // exiftool stores C:/a/b.jpg; Explorer needs C:\a\b.jpg
  let proc;
  if (process.platform === 'win32') {
    // explorer wants /select,"C:\path" as one raw argument (Windows paths cannot contain ")
    const arg = select ? `/select,"${target}"` : `"${target}"`;
    proc = spawn('explorer.exe', [arg], { windowsVerbatimArguments: true, detached: true, stdio: 'ignore' });
  } else if (process.platform === 'darwin') {
    proc = spawn('open', select ? ['-R', target] : [target], { detached: true, stdio: 'ignore' });
  } else {
    proc = spawn('xdg-open', [select ? path.dirname(target) : target], { detached: true, stdio: 'ignore' });
  }
  proc.on('error', (e) => console.error('could not open file manager:', e.message));
  proc.unref();
}

// ---------- overview ----------

app.get('/api/health', async (_req, res) => {
  const info = {
    python: PYTHON,
    root: ROOT,
    folders: { previews: PREVIEW_DIR, sorted: SORTED_DIR, backup: BACKUP_DIR, reviewBackup: REVIEW_BACKUP_DIR, similarBackup: SIMILAR_BACKUP_DIR },
    platform: process.platform,
  };
  try {
    await (await db()).query('SELECT 1');
    res.json({ db: true, ...info });
  } catch (e) {
    res.json({ db: false, error: e.message, ...info });
  }
});

app.get('/api/stats', wrap(async (_req, res) => {
  const { rows } = await (await db()).query(`
    SELECT (SELECT count(*) FROM clients)::int AS clients,
           (SELECT count(*) FROM photos)::int AS photos,
           (SELECT count(*) FROM duplicate_backups)::int AS backups,
           (SELECT count(DISTINCT person_cluster) FROM faces)::int AS people`);
  res.json(rows[0]);
}));

// ---------- clients & events ----------

const DUP_GROUPS_OF_CLIENT = `
  (SELECT count(*) FROM (SELECT d.group_id FROM duplicates d
     WHERE d.group_id IN (SELECT d2.group_id FROM duplicates d2 JOIN photos p2 ON p2.id = d2.photo_id
                          WHERE p2.client_id = c.id)
     GROUP BY d.group_id HAVING count(*) > 1) g)::int`;

app.get('/api/clients', wrap(async (_req, res) => {
  const { rows } = await (await db()).query(`
    SELECT c.id, c.name, c.created_at,
           (SELECT count(*) FROM photos p WHERE p.client_id = c.id)::int AS photos,
           (SELECT count(*) FROM events e WHERE e.client_id = c.id)::int AS events,
           (SELECT count(*) FROM duplicate_backups b WHERE b.client_id = c.id)::int AS backups,
           ${DUP_GROUPS_OF_CLIENT} AS dup_groups,
           (SELECT array_agg(id) FROM (SELECT p.id FROM photos p
              WHERE p.client_id = c.id AND p.preview_path IS NOT NULL
              ORDER BY md5(p.id::text) LIMIT 3) s) AS covers
    FROM clients c ORDER BY c.id DESC`);
  res.json(rows.map((c) => ({ ...c, covers: c.covers || [], exported: fs.existsSync(sortedDirOf(c.name)) })));
}));

// ?blur=<face limit>,<photo limit>: the photos that are in the Blurry tab with these slider
// values, so the event pages can leave them out. Photos marked "Keep" are not blurry.
function blurrySql(req, alias) {
  if (!req.query.blur) return 'false';
  const limits = String(req.query.blur).split(',').map(Number);
  if (limits.length !== 2 || !limits.every(Number.isFinite)) throw new HttpError(400, 'Bad blur limits');
  return `(${alias}.blur_score IS NOT NULL AND NOT ${alias}.keep_blurry AND ${alias}.blur_score <
    CASE WHEN ${alias}.blur_source = 'face' THEN ${limits[0]}::float8 ELSE ${limits[1]}::float8 END)`;
}

app.get('/api/clients/:id', wrap(async (req, res) => {
  const pool = await db();
  const id = int(req.params.id);
  const client = (await pool.query(`
    SELECT c.id, c.name, c.created_at,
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
    exported: fs.existsSync(sortedDirOf(client.name)),
    sortedPath: sortedDirOf(client.name),
    events: events.filter((e) => e.photos > 0).map((e) => ({ ...e, samples: e.samples || [] })),
    noEvent: { ...noEvent, samples: noEvent.samples || [] },
  });
}));

// Delete a client and everything the pipeline made for it.
// Original photos are NOT touched: only database rows, previews and sorted/<client>/ (hard links).
// Files already moved to duplicates_backup/ stay there.
app.delete('/api/clients/:id', wrap(async (req, res) => {
  const id = int(req.params.id);
  if (job.running && (job.clientId === id || job.kind !== 'import')) {
    throw new HttpError(409, `Wait for "${job.title}" to finish first`);
  }
  const pool = await db();
  const client = (await pool.query('SELECT id, name FROM clients WHERE id = $1', [id])).rows[0];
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
  let sortedRemoved = false;
  const sameName = (await pool.query('SELECT count(*)::int AS n FROM clients WHERE name = $1', [client.name])).rows[0].n;
  const sortedDir = sortedDirOf(client.name);
  if (!sameName && insideSorted(sortedDir) && fs.existsSync(sortedDir)) {
    fs.rmSync(sortedDir, { recursive: true, force: true });
    sortedRemoved = true;
  }
  // a finished import of this client is no longer shown (its photos are gone)
  if (!job.running && job.clientId === id) Object.assign(job, { importId: null, status: null, clientId: null, summary: null });
  res.json({ ok: true, name: client.name, photos, previews: previews.length, sortedRemoved });
}));

app.post('/api/clients/:id/reveal', wrap(async (req, res) => {
  const client = (await (await db()).query('SELECT name FROM clients WHERE id = $1', [int(req.params.id)])).rows[0];
  if (!client) throw new HttpError(404, 'Client not found');
  const dir = sortedDirOf(client.name);
  if (!fs.existsSync(dir)) throw new HttpError(404, 'Not exported yet');
  reveal(dir);
  res.json({ ok: true });
}));

app.get('/api/events/:id', wrap(async (req, res) => {
  const { rows } = await (await db()).query(`
    SELECT e.id, e.label, e.started_at, e.ended_at, e.client_id, c.name AS client_name,
           (SELECT count(*) FROM photos p WHERE p.event_id = e.id AND NOT ${blurrySql(req, 'p')})::int AS photos,
           (SELECT count(*) FROM photos p WHERE p.event_id = e.id AND ${blurrySql(req, 'p')})::int AS hidden
    FROM events e LEFT JOIN clients c ON c.id = e.client_id WHERE e.id = $1`, [int(req.params.id)]);
  if (!rows[0]) throw new HttpError(404, 'Event not found');
  res.json(rows[0]);
}));

// rename a folder. No two folders of a client may share a name (same rule as rebuild_folders()
// in ai/classify_events.py): different days get different names, e.g. "marriage/wedding 14 dec".
// A name typed here is kept when the folders are sorted again (events.label_manual).
app.patch('/api/events/:id', wrap(async (req, res) => {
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
  res.json({ ok: true, label });
}));

// every folder name ai/folder_rules.json can give, for the rename list
app.get('/api/folder-names', (_req, res) => res.json(ruleFolderNames()));

// ---------- photos ----------

app.get('/api/photos', wrap(async (req, res) => {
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
}));

app.get('/api/photos/:id', wrap(async (req, res) => {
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
}));

// Move a photo to another folder (event label) of its client: into the client's event with
// that label (the one closest in time), or a new event with that label. If the sorted folder
// was already built, its link there moves too, so sorted/<client>/ matches straight away.
// The photo is marked as moved by hand: sorting again never takes it out (photos.folder_manual).
async function movePhoto(pool, id, label) {
  const photo = (await pool.query(`
    SELECT p.id, p.path, p.client_id, p.event_id, p.taken_at, c.name AS client_name, e.label AS old_label
    FROM photos p LEFT JOIN clients c ON c.id = p.client_id LEFT JOIN events e ON e.id = p.event_id
    WHERE p.id = $1`, [id])).rows[0];
  if (!photo) throw new HttpError(404, 'Photo not found');

  let eventId = (await pool.query(`
    SELECT id FROM events WHERE client_id = $1 AND label = $2
    ORDER BY CASE WHEN $3::timestamp IS NULL THEN 0
                  ELSE abs(extract(epoch FROM (started_at - $3::timestamp))) END
    LIMIT 1`, [photo.client_id, label, photo.taken_at])).rows[0]?.id;
  if (!eventId) {
    eventId = (await pool.query(
      'INSERT INTO events (client_id, label, started_at, ended_at) VALUES ($1, $2, $3, $3) RETURNING id',
      [photo.client_id, label, photo.taken_at],
    )).rows[0].id;
  }
  await pool.query('UPDATE photos SET event_id = $1, folder_manual = true WHERE id = $2', [eventId, id]);
  if (photo.event_id && photo.event_id !== eventId) {
    await pool.query('DELETE FROM events e WHERE e.id = $1 AND NOT EXISTS (SELECT 1 FROM photos p WHERE p.event_id = e.id)', [photo.event_id]);
  }

  // same names as organize_photos.py: sorted/<client>/<main>/<sub>/<photo id>_<file name>
  const clientDir = photo.client_name ? sortedDirOf(photo.client_name) : null;
  if (clientDir && insideSorted(clientDir) && fs.existsSync(clientDir)) {
    const file = `${photo.id}_${path.basename(photo.path.replace(/\\/g, '/'))}`;
    const from = folderDir(clientDir, photo.old_label);
    const to = folderDir(clientDir, label);
    if (from !== to && fs.existsSync(path.join(from, file))) {
      fs.mkdirSync(to, { recursive: true });
      if (!fs.existsSync(path.join(to, file))) fs.renameSync(path.join(from, file), path.join(to, file));
      else fs.rmSync(path.join(from, file), { force: true });
      // remove folders left empty: the sub-folder, then its main folder (never the client folder)
      for (let dir = from; dir !== clientDir && dir.startsWith(clientDir + path.sep); dir = path.dirname(dir)) {
        if (fs.readdirSync(dir).length) break;
        fs.rmdirSync(dir);
      }
    }
  }
  return eventId;
}

// a folder name: "wedding", or main/sub "marriage/wedding" (two levels at most)
function cleanLabel(v) {
  const parts = String(v ?? '').toLowerCase().split('/').map((p) => p.trim().replace(/\s+/g, ' '));
  if (!parts.join('')) throw new HttpError(400, 'Folder name is required');
  if (parts.length > 2 || parts.some((p) => !p)) throw new HttpError(400, 'Use "folder" or "main folder/sub-folder"');
  const label = parts.join('/');
  if (parts[0] === 'people' || parts[0].startsWith('review - ') || label.length > 60) {
    throw new HttpError(400, 'Choose another folder name');
  }
  return label;
}

app.patch('/api/photos/:id', wrap(async (req, res) => {
  const label = cleanLabel(req.body?.label);
  const eventId = await movePhoto(await db(), int(req.params.id), label);
  res.json({ ok: true, event_id: eventId, label });
}));

// move several photos at once. Body: { ids: [..], label }
app.post('/api/photos/move', wrap(async (req, res) => {
  const label = cleanLabel(req.body?.label);
  const ids = [...new Set((req.body?.ids || []).map(int).filter(Boolean))];
  if (!ids.length) throw new HttpError(400, 'Select some photos first');
  const pool = await db();
  for (const id of ids) await movePhoto(pool, id, label);
  res.json({ ok: true, moved: ids.length, label });
}));

async function sendPhotoFile(req, res, column) {
  const { rows } = await (await db()).query(`SELECT ${column} AS file FROM photos WHERE id = $1`, [int(req.params.id)]);
  const file = rows[0]?.file;
  if (!file || !fs.existsSync(file)) return res.status(404).end();
  res.set('Cache-Control', 'private, max-age=3600');
  res.sendFile(path.resolve(file));
}

app.get('/api/photos/:id/preview', wrap((req, res) => sendPhotoFile(req, res, 'preview_path')));
// the upright 1600 px work copy (bigger than the preview; photo viewer). 404 if not made yet.
app.get('/api/photos/:id/work', wrap((req, res) => sendPhotoFile(req, res, 'work_path')));

app.get('/api/photos/:id/original', wrap(async (req, res) => {
  const { rows } = await (await db()).query('SELECT path FROM photos WHERE id = $1', [int(req.params.id)]);
  const ext = path.extname(rows[0]?.path || '').toLowerCase();
  if (!['.jpg', '.jpeg', '.png'].includes(ext)) {
    return sendPhotoFile(req, res, 'preview_path'); // RAW files: browsers can't show them
  }
  return sendPhotoFile(req, res, 'path');
}));

// show the original file in Explorer
// show the photo in Explorer: the original file, or (body { where: 'sorted' }) its link in sorted/<client>/<folder>/
app.post('/api/photos/:id/reveal', wrap(async (req, res) => {
  const { rows } = await (await db()).query(`
    SELECT p.id, p.path, c.name AS client_name, e.label FROM photos p
    LEFT JOIN clients c ON c.id = p.client_id LEFT JOIN events e ON e.id = p.event_id
    WHERE p.id = $1`, [int(req.params.id)]);
  const photo = rows[0];
  if (!photo) throw new HttpError(404, 'Photo not found');
  if (req.body?.where === 'sorted') {
    const target = sortedPlace(photo);
    if (!target) throw new HttpError(404, 'The sorted folder is not built yet. Click "Export sorted folder" on the client page first.');
    reveal(target.file && fs.existsSync(target.file) ? target.file : target.dir, !!target.file && fs.existsSync(target.file));
    return res.json({ ok: true });
  }
  if (!fs.existsSync(photo.path)) throw new HttpError(404, `File not found: ${photo.path}`);
  reveal(photo.path, true);
  res.json({ ok: true });
}));

// where organize_photos.py put a photo: sorted/<client>/<folder path>/<id>_<name>, or null if not built
function sortedPlace(photo) {
  if (!photo.client_name) return null;
  const dir = folderDir(sortedDirOf(photo.client_name), photo.label || photo.event_label);
  if (!fs.existsSync(dir)) return null;
  return { dir, file: path.join(dir, `${photo.id}_${path.basename(photo.path.replace(/\\/g, '/'))}`) };
}

// ---------- people (face clusters) ----------

app.get('/api/people', wrap(async (req, res) => {
  const params = [];
  let clientSql = '';
  if (req.query.client) { params.push(int(req.query.client)); clientSql = 'AND p.client_id = $1'; }
  const { rows } = await (await db()).query(`
    SELECT f.person_cluster AS cluster, pe.name,
           count(DISTINCT f.photo_id)::int AS photos,
           min(p.client_id) AS client_id,
           (array_agg(f.photo_id ORDER BY f.bbox[3] * f.bbox[4] DESC))[1] AS photo_id,
           (array_agg(array_to_string(f.bbox, ',') ORDER BY f.bbox[3] * f.bbox[4] DESC))[1] AS bbox
    FROM faces f
    JOIN photos p ON p.id = f.photo_id
    LEFT JOIN people pe ON pe.cluster = f.person_cluster
    WHERE f.person_cluster IS NOT NULL ${clientSql}
    GROUP BY f.person_cluster, pe.name
    ORDER BY photos DESC, f.person_cluster`, params);
  const names = new Map((await pool.query('SELECT id, name FROM clients')).rows.map((c) => [c.id, c.name]));
  res.json(rows.map((r) => ({
    ...r,
    client_name: names.get(r.client_id) ?? null,
    bbox: r.bbox ? r.bbox.split(',').map(Number) : null,
  })));
}));

app.put('/api/people/:cluster', wrap(async (req, res) => {
  const cluster = int(req.params.cluster);
  const name = String(req.body?.name ?? '').trim();
  const pool = await db();
  if (name) {
    await pool.query(`INSERT INTO people (cluster, name) VALUES ($1, $2)
                      ON CONFLICT (cluster) DO UPDATE SET name = EXCLUDED.name`, [cluster, name]);
  } else {
    await pool.query('DELETE FROM people WHERE cluster = $1', [cluster]);
  }
  res.json({ ok: true, cluster, name: name || null });
}));

// ---------- duplicates ----------

const toDate = (s) => (s ? new Date(String(s).replace(' ', 'T')) : null);

app.get('/api/duplicates', wrap(async (req, res) => {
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
}));

function moveFile(src, dest) {
  try {
    fs.renameSync(src, dest);
  } catch (e) {
    if (e.code !== 'EXDEV') throw e; // another drive: copy, then remove
    fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
    fs.unlinkSync(src);
  }
}

// Review one duplicate group: keep the ticked photos (body { keep: id | [ids] }) and move the
// others to duplicates_backup/, or keep them all ({ keep: 'all' }: the group is just dismissed).
app.post('/api/duplicates/:group/resolve', wrap(async (req, res) => {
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

  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  let moved = 0;
  const skipped = [];
  const gone = []; // moved photos, for their links in sorted/
  for (const m of members) {
    if (keepIds.includes(m.id)) continue;
    if (!fs.existsSync(m.path)) { // nothing to move: the photo only leaves the app (as before)
      await pool.query('DELETE FROM photos WHERE id = $1', [m.id]);
      continue;
    }
    const dest = path.join(BACKUP_DIR, `${m.id}_${path.basename(m.path)}`);
    // the photo row, faces, ... are kept in duplicate_backups.snapshot (Restore on the Backup tab).
    // Its preview stays on disk for the Backup tab.
    const err = await backupOne(pool, m, dest, (conn, snap) => conn.query(
      'INSERT INTO duplicate_backups (client_id, original_path, backup_path, file_size, photo_id, snapshot) VALUES ($1, $2, $3, $4, $5, $6)',
      [m.client_id, m.path, dest, m.file_size, m.id, snap]));
    if (err) { skipped.push(`${path.basename(m.path)}: ${err}`); continue; }
    gone.push({ id: m.id, path: m.path, client_id: m.client_id, backup: dest });
    moved++;
  }
  await removeLinksOf(pool, gone);
  if (!skipped.length) await pool.query('DELETE FROM duplicates WHERE group_id = $1', [group]);
  res.json({ ok: !skipped.length, moved, skipped, error: skipped.length ? `Could not move: ${skipped.join('; ')}` : undefined });
}));

// ---------- search by face ----------
// A photo the user gives is sent to ai/face_worker.py (same face engine as scan_faces.py),
// which returns a fingerprint per face. Each fingerprint is compared with every stored face
// (cosine similarity = dot product of unit vectors). Bands match ai/face_engine.py.
//
// A look-alike stranger can come close to ONE photo of a person, but not to all of them.
// So the score of each face is the average of:
//   - its similarity to the searched face, and
//   - its similarity to the average of the confident matches (>= SEED, which also agree with each other).
// Measured on real photos: real matches 0.81-0.94 -> 0.89+, closest strangers 0.77 -> 0.76.

const STRONG_MATCH = 0.82;
const POSSIBLE_MATCH = 0.70;
const SEED = 0.80;

let faceWorker = null;
function startFaceWorker() {
  const proc = spawn(PYTHON, ['face_worker.py'], {
    cwd: AI_DIR,
    env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8' },
    windowsHide: true,
  });
  const w = { proc, pending: new Map(), nextId: 1, ready: null, stderr: [] };
  w.ready = new Promise((resolve, reject) => { w.onReady = resolve; w.onFail = reject; });
  let buffer = '';
  proc.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop();
    for (const line of lines) {
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.ready) { w.onReady(); continue; }
      const p = w.pending.get(msg.id);
      if (p) { w.pending.delete(msg.id); p.resolve(msg); }
    }
  });
  proc.stderr.on('data', (chunk) => {
    w.stderr.push(chunk.toString('utf8'));
    if (w.stderr.length > 50) w.stderr.shift();
  });
  const fail = (why) => {
    if (faceWorker === w) faceWorker = null;
    const err = new Error(`Face search could not run: ${why}. ${w.stderr.join('').trim().split('\n').slice(-3).join(' ')}`);
    w.onFail(err);
    for (const p of w.pending.values()) p.reject(err);
    w.pending.clear();
  };
  proc.on('error', (e) => fail(e.message));
  proc.on('close', (code) => fail(`the face worker stopped (exit code ${code})`));
  return w;
}
async function findFaces(file) {
  faceWorker ??= startFaceWorker();
  const w = faceWorker;
  await w.ready; // first time: the face models load (some seconds)
  const id = w.nextId++;
  return new Promise((resolve, reject) => {
    w.pending.set(id, { resolve, reject });
    w.proc.stdin.write(`${JSON.stringify({ id, path: file })}\n`);
  });
}

// every stored fingerprint, kept in memory until the faces table changes
let faceIndex = { key: null, faces: [] };
async function storedFaces() {
  const pool = await db();
  const sig = (await pool.query(`SELECT count(*)::int AS n, coalesce(max(id), 0)::int AS m,
    coalesce(sum(person_cluster), 0)::bigint AS s FROM faces WHERE embedding IS NOT NULL`)).rows[0];
  const key = `${sig.n}-${sig.m}-${sig.s}`;
  if (faceIndex.key === key) return faceIndex.faces;
  const { rows } = await pool.query(`
    SELECT f.id, f.photo_id, f.bbox, f.person_cluster, f.embedding, p.client_id
    FROM faces f JOIN photos p ON p.id = f.photo_id WHERE f.embedding IS NOT NULL`);
  const faces = rows.map((r) => {
    const v = Float32Array.from(r.embedding);
    let norm = 0;
    for (const x of v) norm += x * x;
    norm = Math.sqrt(norm) || 1;
    for (let i = 0; i < v.length; i++) v[i] /= norm;
    return { id: r.id, photo_id: r.photo_id, bbox: r.bbox, cluster: r.person_cluster, client_id: r.client_id, v };
  });
  faceIndex = { key, faces };
  return faces;
}
const dot = (a, b) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
};

// uploaded query photos: token -> faces with fingerprints (kept for an hour, at most 20)
const queries = new Map();
function keepQuery(faces) {
  const token = Math.random().toString(36).slice(2) + Date.now().toString(36);
  queries.set(token, { faces, at: Date.now() });
  for (const [t, q] of queries) if (Date.now() - q.at > 3600_000 || queries.size > 20) queries.delete(t);
  return token;
}

app.post('/api/face-search/upload', express.raw({ type: 'image/*', limit: '80mb' }), wrap(async (req, res) => {
  if (!req.body?.length) throw new HttpError(400, 'Send a photo (JPG or PNG)');
  const ext = { 'image/png': '.png', 'image/webp': '.webp', 'image/bmp': '.bmp' }[req.get('content-type')] || '.jpg';
  const file = path.join(os.tmpdir(), `photo-sorter-query-${Date.now()}${ext}`);
  fs.writeFileSync(file, req.body);
  try {
    const answer = await findFaces(file);
    if (answer.error) throw new HttpError(400, `Could not read this photo (${answer.error})`);
    const faces = answer.faces.map((f, i) => ({ index: i, box: f.box.map((n) => Math.round(n)), prob: f.prob, v: Float32Array.from(f.embedding) }));
    const token = keepQuery(faces);
    res.json({
      token, width: answer.width, height: answer.height,
      faces: faces.map(({ index, box, prob }) => ({ index, box, prob })),
    });
  } finally {
    fs.rmSync(file, { force: true });
  }
}));

// Find a face everywhere. Body: { token, face } (an uploaded photo's face),
// { faceId } (a stored face) or { cluster } (a person: the average of their faces).
app.post('/api/face-search', wrap(async (req, res) => {
  const pool = await db();
  const faces = await storedFaces();
  let query;
  let excludeCluster = null;
  if (req.body?.token) {
    const q = queries.get(req.body.token);
    if (!q) throw new HttpError(410, 'This search has expired. Choose the photo again.');
    query = q.faces[int(req.body.face) ?? 0]?.v;
    if (!query) throw new HttpError(400, 'Pick a face');
  } else if (req.body?.faceId) {
    query = faces.find((f) => f.id === int(req.body.faceId))?.v;
    if (!query) throw new HttpError(404, 'Face not found');
  } else if (req.body?.cluster) {
    const cluster = int(req.body.cluster);
    const own = faces.filter((f) => f.cluster === cluster);
    if (!own.length) throw new HttpError(404, 'Person not found');
    query = new Float32Array(own[0].v.length);
    for (const f of own) for (let i = 0; i < query.length; i++) query[i] += f.v[i];
    const n = Math.sqrt(dot(query, query)) || 1;
    for (let i = 0; i < query.length; i++) query[i] /= n;
    excludeCluster = cluster;
  } else {
    throw new HttpError(400, 'Choose a photo or a person');
  }

  // 1. similarity to the searched face
  let scores = faces.map((f) => dot(query, f.v));
  // 2. confident matches that also agree with each other confirm the person
  let seed = faces.filter((_, i) => scores[i] >= SEED);
  if (seed.length >= 2) {
    seed = seed.filter((a) => seed.reduce((s, b) => (b === a ? s : s + dot(a.v, b.v)), 0) / (seed.length - 1) >= SEED);
  }
  let confirmedBy = 0;
  if (seed.length >= 2) {
    const centre = new Float32Array(query.length);
    for (const f of seed) for (let i = 0; i < centre.length; i++) centre[i] += f.v[i];
    const n = Math.sqrt(dot(centre, centre)) || 1;
    for (let i = 0; i < centre.length; i++) centre[i] /= n;
    scores = scores.map((s, i) => (s + dot(centre, faces[i].v)) / 2);
    confirmedBy = seed.length;
  }

  // best matching face per photo
  const best = new Map();
  for (const [i, f] of faces.entries()) {
    const sim = scores[i];
    if (sim < POSSIBLE_MATCH) continue;
    const cur = best.get(f.photo_id);
    if (!cur || sim > cur.sim) best.set(f.photo_id, { ...f, sim });
  }
  const hits = [...best.values()].sort((a, b) => b.sim - a.sim).slice(0, 1000);
  const ids = hits.map((h) => h.photo_id);
  const info = new Map((await pool.query(`
    SELECT p.id, p.path, p.taken_at, c.name AS client_name, e.label AS event_label
    FROM photos p LEFT JOIN clients c ON c.id = p.client_id LEFT JOIN events e ON e.id = p.event_id
    WHERE p.id = ANY($1)`, [ids])).rows.map((r) => [r.id, r]));
  const names = new Map((await pool.query('SELECT cluster, name FROM people')).rows.map((r) => [r.cluster, r.name]));

  res.json({
    strong: STRONG_MATCH,
    possible: POSSIBLE_MATCH,
    searched: faces.length,
    confirmedBy,
    results: hits.filter((h) => info.has(h.photo_id)).map((h) => {
      const p = info.get(h.photo_id);
      return {
        photo_id: h.photo_id,
        face_id: h.id,
        bbox: h.bbox,
        similarity: Math.round(h.sim * 1000) / 1000,
        strong: h.sim >= STRONG_MATCH,
        same_person: excludeCluster !== null && h.cluster === excludeCluster,
        cluster: h.cluster,
        person_name: names.get(h.cluster) ?? null,
        client_id: h.client_id,
        client_name: p.client_name,
        event_label: p.event_label,
        taken_at: p.taken_at,
        name: path.basename(p.path),
        folder: path.dirname(path.resolve(p.path)),
        sorted_folder: sortedPlace(p)?.dir ?? null,
      };
    }),
  });
}));

// ---------- sorted folders ----------

function listFolders(dir) {
  const out = [];
  const count = (d) => fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isFile()).length;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const full = path.join(dir, e.name);
    if (e.name === 'people') {
      for (const p of fs.readdirSync(full, { withFileTypes: true })) {
        if (p.isDirectory()) out.push({ name: `people\\${p.name}`, files: count(path.join(full, p.name)) });
      }
    } else {
      out.push({ name: e.name, files: count(full) });
    }
  }
  return out.sort((a, b) => Number(a.name.startsWith('people')) - Number(b.name.startsWith('people')) || a.name.localeCompare(b.name));
}

app.get('/api/sorted', wrap(async (_req, res) => {
  const clients = (await (await db()).query('SELECT id, name FROM clients ORDER BY id DESC')).rows;
  res.json(clients.map((c) => {
    const dir = sortedDirOf(c.name);
    if (!fs.existsSync(dir)) return { ...c, path: dir, exported: false, folders: [] };
    return { ...c, path: dir, exported: true, builtAt: fs.statSync(dir).mtime, folders: listFolders(dir) };
  }));
}));

// native "pick a folder" dialog (Windows). Elsewhere the folder path is typed in.
app.post('/api/pick-folder', (_req, res) => {
  if (process.platform !== 'win32') return res.status(501).json({ error: 'Type the folder path instead' });
  const script = [
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Windows.Forms',
    '$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true }',
    '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
    "$d.Description = 'Pick the photo folder'",
    "if ($d.ShowDialog($owner) -eq 'OK') { [Console]::Out.Write($d.SelectedPath) }",
  ].join('; ');
  execFile('powershell.exe', ['-NoProfile', '-STA', '-Command', script], { timeout: 10 * 60 * 1000 }, (err, stdout) => {
    if (err && !stdout) return res.status(500).json({ error: 'Could not open the folder picker. Type the path instead.' });
    res.json({ folder: String(stdout).trim() || null });
  });
});

// ---------- review: blurry photos and closed eyes (scores from ai/quality_check.py) ----------

const KEEP_COLUMN = { blurry: 'keep_blurry', eyes: 'keep_eyes' }; // tab -> column; also the allowed tabs

function reviewRequest(body) {
  if (!Object.hasOwn(KEEP_COLUMN, body?.tab)) throw new HttpError(400, 'Unknown tab');
  const ids = Array.isArray(body.ids) ? [...new Set(body.ids)] : [];
  if (!ids.length || !ids.every((id) => Number.isInteger(id) && id > 0)) throw new HttpError(400, 'Pick at least one photo');
  return { tab: body.tab, ids };
}

// Every checked photo with its scores. The page applies the thresholds itself, so moving a
// slider is instant. blink = the most closed eye of any main face (0 open, 1 closed).
app.get('/api/review', wrap(async (req, res) => {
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
}));

// "Keep": the result was wrong. Body: { tab, ids, keep } (keep: false undoes it).
app.post('/api/review/keep', wrap(async (req, res) => {
  const { tab, ids } = reviewRequest(req.body);
  const { rowCount } = await (await db()).query(
    `UPDATE photos SET ${KEEP_COLUMN[tab]} = $1 WHERE id = ANY($2::int[])`, [req.body.keep !== false, ids]);
  res.json({ ok: true, updated: rowCount });
}));

// Move photos to review_backup/. Nothing is ever deleted: the file is moved unchanged and
// review_backups remembers where it came from. Body: { tab, ids, confirm: true }; the page
// only sends confirm after the user said yes.
app.post('/api/review/move', wrap(async (req, res) => {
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
}));

// ---------- similar photos: burst groups and their best photo (ai/group_similar.py) ----------

// { groups: [{ group_id, members }], singles, ungrouped }. members are in capture-time order and
// never change place; best photos have best: true: the ones the user picked (one or more), else
// the one with the highest score. Groups are in the order of their first photo.
// singles = photos with nothing similar.
async function similarPhotos(pool, client) {
  const { rows } = await pool.query(`
    SELECT p.id, p.path, p.client_id, p.event_id, p.taken_at, p.similar_group, p.best_score, p.picked_best,
           p.blur_score, p.blur_source, p.keep_blurry, p.keep_eyes, p.exposure_score,
           max(greatest(f.blink_left, f.blink_right)) AS blink,
           (count(*) FILTER (WHERE f.eye_status = 'unreadable'))::int AS unreadable,
           coalesce(array_agg(DISTINCT f.person_cluster) FILTER (WHERE f.person_cluster IS NOT NULL), '{}') AS people,
           coalesce(json_agg(json_build_object('c', f.person_cluster, 'b', f.bbox)) FILTER (WHERE f.person_cluster IS NOT NULL), '[]') AS faces
    FROM photos p LEFT JOIN faces f ON f.photo_id = p.id
    WHERE p.preview_path IS NOT NULL AND ($1::int IS NULL OR p.client_id = $1)
    GROUP BY p.id
    ORDER BY p.picked_best DESC, p.best_score DESC NULLS LAST, p.file_size DESC NULLS LAST, p.id`, [client]);
  // rows come best-first: the first photo seen of each group is its best one when nothing is picked
  const groups = new Map();
  const singles = [];
  let ungrouped = 0; // photos group_similar.py has not looked at yet
  for (const { path: file, similar_group: group, ...p } of rows) {
    if (p.exposure_score === null) ungrouped++;
    const photo = { ...p, name: path.basename(file), best: false };
    if (group === null) singles.push(photo);
    else if (groups.has(group)) groups.get(group).push(photo);
    else groups.set(group, [photo]);
  }
  for (const members of groups.values()) {
    const picked = members.filter((m) => m.picked_best);
    for (const m of picked.length ? picked : [members[0]]) m.best = true;
  }
  // a group left with one photo (the others were moved to a backup) has nothing similar any more
  for (const [group, members] of groups) {
    if (members.length > 1) continue;
    singles.push({ ...members[0], best: false });
    groups.delete(group);
  }
  const byTime = (a, b) => String(a.taken_at ?? '9').localeCompare(String(b.taken_at ?? '9')) || a.id - b.id;
  const list = [...groups].map(([group_id, members]) => ({ group_id, members: members.sort(byTime) }));
  // names of the people in these photos (people table; "Person 12" when not named)
  const clusters = [...new Set(list.flatMap((g) => g.members.flatMap((m) => m.people)))];
  const names = {};
  if (clusters.length) {
    for (const r of (await pool.query('SELECT cluster, name FROM people WHERE cluster = ANY($1::int[])', [clusters])).rows) names[r.cluster] = r.name;
  }
  return {
    people: Object.fromEntries(clusters.map((c) => [c, names[c] || `Person ${c}`])),
    ungrouped,
    groups: list.sort((a, b) => byTime(a.members[0], b.members[0])),
    singles: singles.sort(byTime),
  };
}
const bestOfGroup = (g) => g.members.filter((m) => m.best);

// "Keep all best photos": the best photos of every group stay, every other photo of the groups
// goes to Backup > Similar. Same rule as keepPlan() in web/client/src/pages/Similar.jsx.
function keepPlan(groups) {
  const keep = groups.flatMap(bestOfGroup);
  const move = groups.flatMap((g) => g.members.filter((m) => !m.best));
  return { keep, move };
}

// what a move would do, shown before it is confirmed:
//   missing: files that cannot be moved now, with the reason
//   lostPeople: people whose every photo in this client would go to the backup, with those photos
async function movePlanDetails(pool, clientId, move) {
  const ids = move.map((m) => m.id);
  const rows = ids.length ? (await pool.query('SELECT id, path FROM photos WHERE id = ANY($1::int[])', [ids])).rows : [];
  const missing = [];
  for (const r of rows) {
    if (fs.existsSync(r.path)) continue;
    const dir = path.dirname(r.path);
    const drive = /^[A-Za-z]:/.test(r.path) ? r.path.slice(0, 2).toUpperCase() : null;
    const reason = drive && !fs.existsSync(`${drive}\\`) ? `drive ${drive} is not connected`
      : !fs.existsSync(dir) ? `folder ${dir} does not exist` : 'file not found';
    missing.push({ id: r.id, name: path.basename(r.path), path: r.path, reason });
  }
  const lost = ids.length ? (await pool.query(`
    SELECT f.person_cluster AS cluster, pe.name,
           json_agg(json_build_object('id', f.photo_id, 'bbox', f.bbox) ORDER BY p.taken_at, f.photo_id) AS photos
    FROM faces f JOIN photos p ON p.id = f.photo_id LEFT JOIN people pe ON pe.cluster = f.person_cluster
    WHERE p.client_id = $1 AND f.person_cluster IS NOT NULL
    GROUP BY f.person_cluster, pe.name
    HAVING bool_and(p.id = ANY($2::int[]))
    ORDER BY f.person_cluster`, [clientId, ids])).rows : [];
  return {
    missing,
    lostPeople: lost.map((r) => ({ cluster: r.cluster, name: r.name || `Person ${r.cluster}`, photos: r.photos })),
  };
}

app.get('/api/similar', wrap(async (req, res) => {
  res.json(await similarPhotos(await db(), int(req.query.client)));
}));

// Best photos of a group. Body:
//   { id }               "Make best": this photo is the only best one of its group
//   { id, also: true }   "Also best": one more best photo (the ones already best stay best)
//   { id, also: false }  "Not best": no longer one of the best (a group always keeps at least one)
//   { id, auto: true }   "Use score instead": forget the choices, the highest score decides
app.post('/api/similar/best', wrap(async (req, res) => {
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
}));

// ---------- Backup > Similar ----------
// "Move the rest to Backup": every photo of a similar group that is not its best one. The file
// and its RAW companions are moved (never deleted) to backup/similar/<id>_<name>; the database
// row is removed from the app but kept, with its faces, album places etc., in similar_backups, so
// Restore puts the photo back exactly where it was. Previews and work copies stay on disk.

const groupsLeft = (groups) => groups.filter((g) => !g.members.some((m) => m.picked_best)).length;

// before "Keep all best photos" asks: the numbers, files that cannot move, people left without a photo
app.get('/api/similar/plan', wrap(async (req, res) => {
  const pool = await db();
  const clientId = int(req.query.client);
  const { groups } = await similarPhotos(pool, clientId);
  const { keep, move } = keepPlan(groups);
  const inGroups = groups.reduce((n, g) => n + g.members.length, 0);
  res.json({
    groups: groups.length, inGroups, keep: keep.length, move: move.length, left: groupsLeft(groups),
    ...(await movePlanDetails(pool, clientId, move)),
  });
}));

// "Select all best photos": the suggested best photo of every group without a choice is accepted
app.post('/api/similar/accept', wrap(async (req, res) => {
  const pool = await db();
  const { groups } = await similarPhotos(pool, int(req.body?.client));
  const ids = groups.filter((g) => !g.members.some((m) => m.picked_best)).flatMap(bestOfGroup).map((m) => m.id);
  if (ids.length) await pool.query('UPDATE photos SET picked_best = true WHERE id = ANY($1::int[])', [ids]);
  res.json({ ok: true, accepted: ids.length });
}));

// The links (or copies) of moved photos in sorted/<client>/ (organize_photos.py: <id>_<name>), so
// a person whose photos all moved has no folder left there either. Removing a link never removes a
// photo: the file itself is in the backup. A copy is removed only when it has the size of the moved
// file. Folders left empty (people/person_65, ...) are removed too. photos: [{ id, path, client_id, backup }]
async function removeLinksOf(pool, photos) {
  if (!photos.length) return;
  const names = new Map((await pool.query('SELECT id, name FROM clients WHERE id = ANY($1::int[])',
    [[...new Set(photos.map((p) => p.client_id))]])).rows.map((c) => [c.id, c.name]));
  for (const [clientId, name] of names) {
    const dir = sortedDirOf(name);
    if (!dir || !insideSorted(dir) || !fs.existsSync(dir)) continue;
    const files = new Map(photos.filter((p) => p.client_id === clientId)
      .map((p) => [`${p.id}_${path.basename(p.path.replace(/\\/g, '/'))}`, p.backup]));
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const f = path.join(d, e.name);
        if (e.isDirectory()) {
          walk(f);
          try { if (!fs.readdirSync(f).length) fs.rmdirSync(f); } catch { /* leave it */ }
        } else if (files.has(e.name)) {
          try {
            const st = fs.statSync(f);
            const backup = files.get(e.name);
            if (st.nlink > 1 || (backup && fs.existsSync(backup) && fs.statSync(backup).size === st.size)) fs.unlinkSync(f);
          } catch { /* leave it */ }
        }
      }
    };
    walk(dir);
  }
}

// Move one photo to a backup folder: save its backup row (insert(conn, snapshot)), take it out of
// the app (faces, ... cascade; kept in the snapshot), move the file. All or nothing: on failure the
// file is put back and the error is returned.
async function backupOne(pool, photo, dest, insert) {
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

const moveError = (e) => ({ EBUSY: 'the file is open in another program', EPERM: 'Windows refused access to the file (open or read-only?)',
  EACCES: 'no permission to move the file', ENOSPC: 'the disk is full', EXDEV: 'could not copy to the backup drive' }[e.code] || e.message);

// A photo with everything that points to it, as it is now: the backup tables keep it so Restore
// can put it back with the same id and the same faces, so the same person numbers and names.
async function photoSnapshot(conn, id) {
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
async function restoreSnapshot(conn, snap, { duplicates = true, photo: photoChanges = {} } = {}) {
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

const hasGuestMatches = async (conn) => (await conn.query("SELECT to_regclass('guest_matches') IS NOT NULL AS ok")).rows[0].ok;

// "Keep all best photos". Body: { client, count, confirm: true }. Only when every group has a best
// photo the user chose or accepted. count = the number of photos to move that the user confirmed:
// if the groups changed since, nothing is moved. A file that cannot be moved stays where it is
// and is named in "skipped".
app.post('/api/similar/backup', wrap(async (req, res) => {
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
}));

// The three backup folders. Each keeps the photo's snapshot (photoSnapshot) for Restore; rows moved
// before snapshots existed (duplicates, review) have none: their file is there, Restore is not.
const BACKUPS = {
  similar: { table: 'similar_backups', dir: SIMILAR_BACKUP_DIR },
  duplicates: { table: 'duplicate_backups', dir: BACKUP_DIR },
  review: { table: 'review_backups', dir: REVIEW_BACKUP_DIR },
};
const backupKind = (kind) => {
  if (!Object.hasOwn(BACKUPS, kind)) throw new HttpError(404, 'Unknown backup folder');
  return BACKUPS[kind];
};

// Backup tab: { similar: [{ group_id, items }], duplicates: [items], review: [items], folders }
// similar is group by group; everything in capture-time order
app.get('/api/clients/:id/backups', wrap(async (req, res) => {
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
  res.json({
    folder: SIMILAR_BACKUP_DIR,
    folders: Object.fromEntries(Object.entries(BACKUPS).map(([k, v]) => [k, v.dir])),
    similar: [...groups.values()],
    duplicates: await others('duplicate_backups'),
    review: await others('review_backups', ', reason'),
  });
}));

app.post('/api/backups/:kind/reveal', wrap(async (req, res) => {
  const { dir } = backupKind(req.params.kind);
  fs.mkdirSync(dir, { recursive: true });
  reveal(dir);
  res.json({ ok: true });
}));

// the preview the photo had (kept on disk when it was moved)
app.get('/api/backups/:kind/:id/preview', wrap(async (req, res) => {
  const { table } = backupKind(req.params.kind);
  const { rows } = await (await db()).query(`SELECT snapshot->'photo'->>'preview_path' AS file FROM ${table} WHERE id = $1`, [int(req.params.id)]);
  const file = rows[0]?.file;
  if (!file || !fs.existsSync(file)) return res.status(404).end();
  res.set('Cache-Control', 'private, max-age=3600');
  res.sendFile(path.resolve(file));
}));

// Restore: the file (and RAW companions) go back to their original place, and the photo comes
// back into the app with the same id, its faces (so the same person number and name), folder,
// similar group, album places, ...
app.post('/api/backups/:kind/:id/restore', wrap(async (req, res) => {
  const kind = req.params.kind;
  const { table, dir } = backupKind(kind);
  const pool = await db();
  const b = (await pool.query(`SELECT * FROM ${table} WHERE id = $1`, [int(req.params.id)])).rows[0];
  if (!b) throw new HttpError(404, 'This photo was already restored');
  if (!b.snapshot) {
    throw new HttpError(409, `This photo was moved before Restore existed for this folder. The file is at ${b.backup_path}; import it again to bring it back.`);
  }
  if (job.running && (job.clientId === null || job.clientId === b.client_id)) {
    throw new HttpError(409, `Wait for "${job.title}" to finish first`);
  }
  const files = [[b.backup_path, b.original_path], ...(b.companions || []).map((c) => [c.backup, c.original])];
  if (!fs.existsSync(b.backup_path)) throw new HttpError(404, `The file is no longer in ${path.basename(dir)}: ${b.backup_path}`);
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
  await relinkPhoto(pool, photo.id).catch(() => { /* the next Export sorted folder makes it */ });
  res.json({ ok: true, photo_id: photo.id, path: b.original_path });
}));

// After Restore: the photo's links in sorted/<client>/ again (its folder and people/<name>/), as
// organize_photos.py makes them, but only if that client was exported already.
async function relinkPhoto(pool, id) {
  const r = (await pool.query(`
    SELECT p.id, p.path, c.name AS client, e.label,
           coalesce(array_agg(DISTINCT coalesce(pe.name, 'person_' || f.person_cluster))
             FILTER (WHERE f.person_cluster IS NOT NULL), '{}') AS people
    FROM photos p JOIN clients c ON c.id = p.client_id LEFT JOIN events e ON e.id = p.event_id
    LEFT JOIN faces f ON f.photo_id = p.id LEFT JOIN people pe ON pe.cluster = f.person_cluster
    WHERE p.id = $1 GROUP BY p.id, c.name, e.label`, [id])).rows[0];
  const clientDir = r && sortedDirOf(r.client);
  if (!r || !insideSorted(clientDir) || !fs.existsSync(clientDir) || !fs.existsSync(r.path)) return;
  const name = `${r.id}_${path.basename(r.path.replace(/\\/g, '/'))}`;
  for (const dir of [folderDir(clientDir, r.label), ...r.people.map((n) => path.join(clientDir, 'people', safeName(n)))]) {
    const dest = path.join(dir, name);
    if (fs.existsSync(dest)) continue;
    fs.mkdirSync(dir, { recursive: true });
    try { fs.linkSync(r.path, dest); } catch { fs.copyFileSync(r.path, dest); } // another drive: a copy
  }
}

// ---------- Best Photos group and albums ----------

// run fn(conn) as one transaction
async function transaction(fn) {
  const conn = await (await db()).connect();
  try {
    await conn.query('BEGIN');
    const result = await fn(conn);
    await conn.query('COMMIT');
    return result;
  } catch (e) {
    await conn.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
}

async function needClient(conn, id) {
  const client = (await conn.query('SELECT id, name FROM clients WHERE id = $1', [id])).rows[0];
  if (!client) throw new HttpError(404, 'Client not found');
  return client;
}

// photo ids from the browser: no repeats, all of this client
async function clientPhotoIds(conn, clientId, input) {
  const ids = Array.isArray(input) ? [...new Set(input)] : [];
  if (!ids.length || !ids.every((id) => Number.isInteger(id) && id > 0)) throw new HttpError(400, 'Pick at least one photo');
  const { rows } = await conn.query('SELECT id FROM photos WHERE client_id = $1 AND id = ANY($2::int[])', [clientId, ids]);
  if (rows.length !== ids.length) throw new HttpError(400, 'Some photos are no longer in this client. Reload the page.');
  return ids;
}

const withName = ({ path: file, ...p }) => ({ ...p, name: path.basename(file) });

app.get('/api/clients/:id/best-group', wrap(async (req, res) => {
  const pool = await db();
  const id = int(req.params.id);
  const exists = (await pool.query('SELECT 1 FROM best_groups WHERE client_id = $1', [id])).rowCount > 0;
  const { rows } = await pool.query(`
    SELECT p.id, p.path, p.taken_at, g.state FROM best_group_photos g JOIN photos p ON p.id = g.photo_id
    WHERE g.client_id = $1 ORDER BY p.taken_at NULLS LAST, p.id`, [id]);
  const photos = rows.map(withName);
  res.json({ exists, photos: photos.filter((p) => p.state !== 'removed'), removed: photos.filter((p) => p.state === 'removed') });
}));

// Collect the group: the best photo of every similar group, plus single photos that are sharp
// and have open eyes (a face whose eyes could not be measured does not count as open).
// Body: { face, photo, eyes } = the limits of the Review sliders. "Keep" there means the photo
// is fine. Photos added or removed by hand stay as they are.
app.post('/api/clients/:id/best-group/collect', wrap(async (req, res) => {
  const limits = ['face', 'photo', 'eyes'].map((k) => req.body?.[k]);
  if (!limits.every(Number.isFinite)) throw new HttpError(400, 'Bad limits');
  const [face, photo, eyes] = limits;
  const id = int(req.params.id);
  const pool = await db();
  await needClient(pool, id);
  const { groups, singles } = await similarPhotos(pool, id);
  const sharp = (p) => p.keep_blurry || (p.blur_score !== null && p.blur_score >= (p.blur_source === 'face' ? face : photo));
  const open = (p) => p.keep_eyes || (!p.unreadable && (p.blink === null || p.blink < eyes));
  const ids = [...groups.flatMap(bestOfGroup), ...singles.filter((p) => sharp(p) && open(p))].map((p) => p.id);
  await transaction(async (conn) => {
    await conn.query('INSERT INTO best_groups (client_id) VALUES ($1) ON CONFLICT (client_id) DO UPDATE SET updated_at = now()', [id]);
    await conn.query("DELETE FROM best_group_photos WHERE client_id = $1 AND state = 'auto'", [id]);
    await conn.query(`INSERT INTO best_group_photos (client_id, photo_id) SELECT $1, unnest($2::int[])
      ON CONFLICT (client_id, photo_id) DO NOTHING`, [id, ids]);
  });
  res.json({ ok: true, collected: ids.length });
}));

// Add or remove by hand. Body: { ids, add: true | false }
app.post('/api/clients/:id/best-group/photos', wrap(async (req, res) => {
  const id = int(req.params.id);
  await transaction(async (conn) => {
    await needClient(conn, id);
    const ids = await clientPhotoIds(conn, id, req.body?.ids);
    await conn.query('INSERT INTO best_groups (client_id) VALUES ($1) ON CONFLICT (client_id) DO UPDATE SET updated_at = now()', [id]);
    await conn.query(`INSERT INTO best_group_photos (client_id, photo_id, state) SELECT $1, unnest($2::int[]), $3
      ON CONFLICT (client_id, photo_id) DO UPDATE SET state = excluded.state`, [id, ids, req.body.add === false ? 'removed' : 'added']);
  });
  res.json({ ok: true });
}));

const ALBUM_SQL = `
  SELECT a.id, a.client_id, a.name, a.cover_photo_id, a.updated_at, a.exported_at, a.export_path,
         (SELECT count(*) FROM album_photos ap WHERE ap.album_id = a.id)::int AS photo_count,
         coalesce(a.cover_photo_id, (SELECT ap.photo_id FROM album_photos ap WHERE ap.album_id = a.id
                                     ORDER BY ap.position LIMIT 1)) AS cover
  FROM albums a`;
const albumInfo = ({ export_path: dir, exported_at: at, updated_at: updated, ...a }) => ({
  ...a,
  folder: dir && fs.existsSync(dir) ? dir : null,
  status: !at || !dir || !fs.existsSync(dir) ? 'new' : at < updated ? 'changed' : 'exported',
});

app.get('/api/clients/:id/albums', wrap(async (req, res) => {
  const { rows } = await (await db()).query(`${ALBUM_SQL} WHERE a.client_id = $1 ORDER BY a.id DESC`, [int(req.params.id)]);
  res.json(rows.map(albumInfo));
}));

async function readAlbum(id) {
  const pool = await db();
  const album = (await pool.query(`${ALBUM_SQL} WHERE a.id = $1`, [id])).rows[0];
  if (!album) throw new HttpError(404, 'Album not found');
  const { rows } = await pool.query(`
    SELECT p.id, p.path FROM album_photos ap JOIN photos p ON p.id = ap.photo_id
    WHERE ap.album_id = $1 ORDER BY ap.position, p.id`, [id]);
  return { ...albumInfo(album), photos: rows.map(withName) };
}

app.get('/api/albums/:id', wrap(async (req, res) => res.json(await readAlbum(int(req.params.id)))));

// Create (albumId null) or change an album. Body: { name, photos: [ids in order], cover }
async function saveAlbum(clientId, albumId, body) {
  const name = String(body?.name ?? '').replace(/\s+/g, ' ').trim();
  if (!name) throw new HttpError(400, 'Give the album a name');
  if (name.length > 80) throw new HttpError(400, 'The album name is too long (80 letters at most)');
  try {
    return await transaction(async (conn) => {
      await needClient(conn, clientId);
      const ids = await clientPhotoIds(conn, clientId, body.photos);
      const cover = ids.includes(body.cover) ? body.cover : null;
      const { rows } = albumId === null
        ? await conn.query('INSERT INTO albums (client_id, name, cover_photo_id) VALUES ($1, $2, $3) RETURNING id', [clientId, name, cover])
        : await conn.query('UPDATE albums SET name = $2, cover_photo_id = $3, updated_at = now() WHERE id = $1 RETURNING id', [albumId, name, cover]);
      await conn.query('DELETE FROM album_photos WHERE album_id = $1', [rows[0].id]);
      await conn.query(`INSERT INTO album_photos (album_id, photo_id, position)
        SELECT $1, t.id, t.n FROM unnest($2::int[]) WITH ORDINALITY AS t(id, n)`, [rows[0].id, ids]);
      return rows[0].id;
    });
  } catch (e) {
    if (e.code === '23505') throw new HttpError(409, `This client already has an album called "${name}"`);
    throw e;
  }
}

app.post('/api/clients/:id/albums', wrap(async (req, res) => {
  res.json(await readAlbum(await saveAlbum(int(req.params.id), null, req.body)));
}));

app.put('/api/albums/:id', wrap(async (req, res) => {
  const album = await readAlbum(int(req.params.id));
  res.json(await readAlbum(await saveAlbum(album.client_id, album.id, req.body)));
}));

// only the album in the app: an exported folder and the photos stay
app.delete('/api/albums/:id', wrap(async (req, res) => {
  if (job.running && job.kind === 'album') throw new HttpError(409, `Wait for "${job.title}" to finish first`);
  const { rowCount } = await (await db()).query('DELETE FROM albums WHERE id = $1', [int(req.params.id)]);
  if (!rowCount) throw new HttpError(404, 'Album not found');
  res.json({ ok: true });
}));

app.post('/api/albums/:id/export', wrap(async (req, res) => {
  const album = await readAlbum(int(req.params.id));
  const client = await needClient(await db(), album.client_id);
  startJob(
    { kind: 'album', title: `Exporting album ${album.name}`, clientId: client.id, clientName: client.name },
    [{ id: 'album', label: 'Copying photos and making the PDF', args: ['export_album.py', '--album', String(album.id)] }],
  );
  res.json(jobStatus());
}));

app.post('/api/albums/:id/reveal', wrap(async (req, res) => {
  const { folder } = await readAlbum(int(req.params.id));
  if (!folder || !path.resolve(folder).startsWith(ALBUMS_DIR + path.sep)) throw new HttpError(404, 'Not exported yet');
  reveal(folder);
  res.json({ ok: true });
}));

// ---------- jobs: import, export, single pipeline steps ----------

const STEPS = [
  { id: 'scan', script: 'scan_exif.py', title: 'Reading photo details', detail: 'Read EXIF (date, camera, size) of every JPG/RAW in a folder and register a client.', needsFolder: true },
  { id: 'analyze', script: 'analyze_photos.py', title: 'Making small previews', detail: 'Read each new original once: SHA-256, an upright 1600 px work copy (draft decoding), a 512 px preview and pHash from it.' },
  { id: 'duplicates', script: 'find_duplicates.py', title: 'Finding duplicates', detail: 'Inside each client: group exact copies (same SHA-256) and look-alikes (pHash distance 8 or less, multi-index hashing).' },
  { id: 'remove', script: 'remove_duplicates.py', title: 'Move all duplicates to backup', detail: 'Keep the largest file in each group, move the rest to duplicates_backup. Dry run unless Apply is ticked.', canApply: true },
  { id: 'events', script: 'group_events.py', title: 'Grouping into events', detail: 'Split each client\'s photos into events wherever there is a gap of more than 3 hours.' },
  { id: 'classify', script: 'classify_events.py', title: 'Sorting into folders', detail: 'CLIP looks at every photo and puts it into a folder by what is in it: first the main type (marriage, travel, birthday, stage show, family, ...), then the sub-folder (marriage/gaye holud, marriage/wedding, travel/river, ...). Photos it is not sure about go into "unsorted". Folders and limits are in ai/folder_rules.json. Photos you moved by hand stay where you put them.' },
  { id: 'faces', script: 'scan_faces.py', title: 'Finding faces', detail: 'Find clear faces in the 1600 px work copy of each photo, never the original (MTCNN, 95% sure or more) and store a fingerprint (FaceNet).' },
  { id: 'cluster', script: 'cluster_faces.py', title: 'Grouping people', detail: 'Faces with similar fingerprints become the same person; two faces in one photo never do.' },
  { id: 'quality', script: 'quality_check.py', title: 'Checking blur and eyes', detail: 'Score how sharp each photo is (OpenCV) and whether eyes are closed (MediaPipe), for the Review page. Run it again after "Finding faces".' },
  { id: 'similar', script: 'group_similar.py', title: 'Picking the best photos', detail: 'Group burst shots (alike and at most 5 seconds apart) and score them: sharpness, then open eyes, then exposure. Your own "Make best" choices are kept.' },
  { id: 'organize', script: 'organize_photos.py', title: 'Building sorted folders', detail: 'Hard-link every photo into sorted/<client>/<event>/ and sorted/<client>/people/<person>/.' },
];
const IMPORT_STEPS = ['scan', 'analyze', 'duplicates', 'events', 'classify', 'faces', 'cluster', 'quality', 'similar', 'organize'];
// "Run all" in Settings for every client: everything except scan (needs a folder) and moving duplicates
const RUN_ALL_STEPS = ['analyze', 'duplicates', 'events', 'classify', 'faces', 'cluster', 'quality', 'similar', 'organize'];

// ---------- the running job (import, export or single steps) ----------
// One job at a time. Its state lives here; an IMPORT is also written to the import_jobs table
// (db/import_jobs.sql) about once a second, so a closed tab, a refresh or a restart of this
// server never loses it, and a paused import can be resumed later.
//
// The Python scripts report progress with machine-readable lines (ai/progress.py):
//   PROGRESS<TAB>{done, total, bytes, file, errors}   at most every 0.5 s
//   PHOTOS<TAB>[{id, name, status}]                    photos whose preview is on disk now
//   PRESCAN<TAB>{files_total, photos_total, ...}       before an import (ai/prescan.py)
// From these the server works out speed (average of the last few seconds) and time left.

const job = {
  running: false, kind: null, title: null, step: null, clientId: null, clientName: null,
  steps: [], stepIndex: -1, done: 0, total: 0, photoCount: 0, result: null, error: null,
  startedAt: null, endedAt: null, exitCode: null, log: [], proc: null, stopped: false,
  // imports only
  importId: null, status: null, folder: null, prescan: null, bytesDone: 0, currentFile: null,
  errorsBefore: 0, stepErrors: 0, samples: [], activeSeconds: 0, activeSince: null,
  summary: null, pausing: false, cancelling: false, structured: false,
};
const listeners = new Set();
const SPEED_WINDOW_MS = 8000; // speed = average over the last 8 seconds (no jumping numbers)

function emit(type, data) {
  const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of listeners) res.write(msg);
}
function percent() {
  const n = job.steps.length;
  if (!n) return 0;
  if (!job.running && job.exitCode === 0) return 100;
  const finished = job.steps.filter((s) => s.state === 'done').length;
  const part = job.total ? Math.min(1, job.done / job.total) : 0;
  return Math.round(((finished + part) / n) * 100);
}
const activeSeconds = () => job.activeSeconds + (job.activeSince ? (Date.now() - job.activeSince) / 1000 : 0);

// photos/s and MB/s over the last few seconds of this step, and the time this step still needs
function speed() {
  const s = job.samples;
  if (s.length < 2) return { photosPerSec: null, mbPerSec: null, etaSeconds: null };
  const a = s[0], b = s[s.length - 1];
  const secs = (b.t - a.t) / 1000;
  if (secs < 2) return { photosPerSec: null, mbPerSec: null, etaSeconds: null }; // too early to tell
  const photosPerSec = (b.done - a.done) / secs;
  const mbPerSec = (b.bytes - a.bytes) / secs / 1e6;
  const etaSeconds = photosPerSec > 0 && job.total ? Math.max(0, (job.total - job.done) / photosPerSec) : null;
  return { photosPerSec, mbPerSec: mbPerSec > 0 ? mbPerSec : null, etaSeconds };
}

const jobStatus = () => ({
  running: job.running, kind: job.kind, title: job.title, step: job.step,
  clientId: job.clientId, clientName: job.clientName, steps: job.steps, stepIndex: job.stepIndex,
  done: job.done, total: job.total, photoCount: job.photoCount, percent: percent(),
  result: job.result, error: job.error, startedAt: job.startedAt, endedAt: job.endedAt, exitCode: job.exitCode,
  importId: job.importId, status: job.status, folder: job.folder, prescan: job.prescan, zoom: job.zoom ? { preview: job.zoom.preview, file: job.zoom.file } : null,
  bytesDone: job.bytesDone, bytesTotal: job.prescan?.bytes_total ?? null, currentFile: job.currentFile,
  errors: job.errorsBefore + job.stepErrors, activeSeconds: activeSeconds(), summary: job.summary,
  ...speed(),
});

let lastEmit = 0;
function emitStatus(force = false) {
  const now = Date.now();
  if (!force && now - lastEmit < 500) return; // at most 2 updates a second
  lastEmit = now;
  emit('status', jobStatus());
  saveImport(force);
}
function logLine(line) {
  job.log.push(line);
  if (job.log.length > 5000) job.log.splice(0, job.log.length - 5000);
  emit('log', line);
}

// ---- import_jobs table ----
let lastSave = 0;
function saveImport(force = false) {
  if (!job.importId) return;
  const now = Date.now();
  if (!force && now - lastSave < 1000) return; // about once a second is plenty
  lastSave = now;
  pool.query(`
    UPDATE import_jobs SET client_id = (SELECT id FROM clients WHERE id = $2), status = $3, step_index = $4, done = $5, total = $6,
      bytes_done = $7, errors = $8, current_file = $9, active_seconds = $10, summary = $11, error = $12,
      files_total = $13, photos_total = $14, companions_total = $15, bytes_total = $16,
      updated_at = now(), ended_at = CASE WHEN $3 IN ('done', 'failed', 'cancelled') THEN now() ELSE NULL END
    WHERE id = $1`,
  [job.importId, job.clientId, job.status, Math.max(0, job.stepIndex), job.done, job.total, job.bytesDone,
    job.errorsBefore + job.stepErrors, job.currentFile, activeSeconds(), job.summary, job.error,
    job.prescan?.files_total ?? null, job.prescan?.photos_total ?? null,
    job.prescan?.companions_total ?? null, job.prescan?.bytes_total ?? null])
    .catch((e) => console.error('could not save import job:', e.message));
}

// read progress and results from what the Python scripts print; false = don't put it in the log
function readLine(line) {
  let m = line.match(/^PROGRESS\t(.+)$/);
  if (m) {
    let p;
    try { p = JSON.parse(m[1]); } catch { return false; }
    job.structured = true;
    Object.assign(job, { done: p.done, total: p.total, currentFile: p.file ?? null, stepErrors: p.errors ?? 0 });
    if (job.step === 'analyze') job.bytesDone = p.bytes ?? 0; // the step that reads the originals
    const t = Date.now();
    job.samples.push({ t, done: p.done, bytes: p.bytes ?? 0 });
    while (job.samples.length > 2 && t - job.samples[1].t > SPEED_WINDOW_MS) job.samples.shift();
    emitStatus();
    return false;
  }
  m = line.match(/^PHOTOS\t(.+)$/);
  if (m) {
    try { emit('photos', { importId: job.importId, photos: JSON.parse(m[1]) }); } catch { /* ignore */ }
    return false;
  }
  m = line.match(/^PRESCAN\t(.+)$/);
  if (m) {
    try { job.prescan = JSON.parse(m[1]); job.photoCount = job.prescan.photos_total; } catch { /* ignore */ }
    emitStatus(true);
    return true;
  }
  m = line.match(/^FOLDER\t(.+)\t(\d+)$/);
  if (m) {
    job.result ??= { folders: [] };
    job.result.folders.push({ name: m[1].replace(/\//g, '\\'), files: Number(m[2]) });
    emitStatus(true);
    return true;
  }
  m = line.match(/^ALBUM\t(\d+)\t(\d+)\t(.+)$/);
  if (m) {
    job.result = { album: Number(m[1]), files: Number(m[2]), folder: m[3] };
    return emitStatus(true);
  }
  m = line.match(/^REEL\t(.+)$/);
  if (m) {
    if (job.reelMusic) fs.writeFileSync(m[1].replace(/\.mp4$/i, '.json'), JSON.stringify({ music: job.reelMusic }, null, 2));
    job.result = { reel: path.relative(REELS_DIR, m[1]).split(path.sep).join('/'), music: job.reelMusic || null };
    emitStatus(true);
    return true;
  }
  m = line.match(/^Found (\d+) photo files/);
  if (m) job.photoCount ||= Number(m[1]);
  m = line.match(/^Client id=(\d+)$/) || line.match(/\(id=(\d+)\) scanned/);
  if (m) job.clientId = Number(m[1]);
  // steps without PROGRESS lines: "done 40/1359"
  m = !job.structured && line.match(/\b(\d+)\/(\d+)\b/);
  if (m) {
    job.done = Number(m[1]);
    job.total = Number(m[2]);
    emitStatus();
  }
  return true;
}

function runPython(args) {
  return new Promise((resolve) => {
    logLine(`$ python ${args.join(' ')}`);
    // no shell: arguments are passed as-is, so a folder name can't inject commands
    const proc = spawn(PYTHON, args, {
      cwd: AI_DIR,
      env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8', PHOTO_SORTER_PROGRESS: '1' },
      windowsHide: true,
    });
    job.proc = proc;
    let buffer = '';
    let settled = false;
    const handle = (line) => { if (readLine(line)) logLine(line); };
    const onData = (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop();
      lines.forEach(handle);
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    const finish = (code) => {
      if (settled) return;
      settled = true;
      if (buffer) handle(buffer);
      job.proc = null;
      resolve(code);
    };
    proc.on('error', (e) => { logLine(`Could not start Python (${PYTHON}): ${e.message}`); finish(-1); });
    proc.on('close', (code) => finish(code ?? -1));
  });
}

// run tasks one after another; tasks = [{ id, label, args: [...] | () => [...] , check?: () => error }]
// meta.startIndex: begin there (Resume); the steps before it are shown as done.
function startJob(meta, tasks) {
  if (job.running) throw new HttpError(409, `"${job.title}" is still running`);
  const startIndex = meta.startIndex ?? 0;
  Object.assign(job, {
    running: true, kind: meta.kind, title: meta.title, step: tasks[startIndex].id,
    clientId: meta.clientId ?? null, clientName: meta.clientName ?? null,
    steps: tasks.map((t, i) => ({ id: t.id, label: t.label, state: i < startIndex ? 'done' : 'waiting' })), stepIndex: -1,
    done: 0, total: 0, photoCount: meta.prescan?.photos_total ?? 0, result: null, error: null,
    startedAt: meta.startedAt ?? new Date().toISOString(), endedAt: null, exitCode: null, log: [], stopped: false, reelMusic: null, zoom: null,
    importId: meta.importId ?? null, status: 'running', folder: meta.folder ?? null, prescan: meta.prescan ?? null,
    bytesDone: meta.bytesDone ?? 0, currentFile: null, errorsBefore: meta.errors ?? 0, stepErrors: 0, samples: [],
    activeSeconds: meta.activeSeconds ?? 0, activeSince: Date.now(), summary: null,
    pausing: false, cancelling: false, structured: false,
  });
  emitStatus(true);

  (async () => {
    let code = 0;
    for (let i = startIndex; i < tasks.length; i++) {
      const t = tasks[i];
      job.errorsBefore += job.stepErrors;
      Object.assign(job, { stepIndex: i, step: t.id, done: 0, total: 0, stepErrors: 0, samples: [], structured: false, currentFile: null });
      job.steps[i].state = 'running';
      emitStatus(true);
      code = await runPython(typeof t.args === 'function' ? t.args() : t.args);
      if (job.pausing || job.cancelling) { job.steps[i].state = 'waiting'; break; }
      const problem = code === 0 && t.check ? t.check() : null;
      if (problem) { job.error = problem; code = -1; }
      job.steps[i].state = code === 0 ? 'done' : 'failed';
      if (t.id === 'analyze' && code === 0 && job.prescan) job.bytesDone = job.prescan.bytes_total;
      if (code !== 0) break;
    }
    job.errorsBefore += job.stepErrors;
    job.stepErrors = 0;
    job.activeSeconds = activeSeconds();
    job.activeSince = null;
    if (job.pausing) {
      Object.assign(job, { running: false, status: 'paused', exitCode: null, currentFile: null, samples: [] });
      logLine('⏸ paused');
    } else if (job.cancelling) {
      Object.assign(job, { running: false, status: 'cancelled', endedAt: new Date().toISOString(), exitCode: -1, error: 'Cancelled' });
      logLine('✖ cancelled');
    } else {
      if (code !== 0 && !job.error) {
        job.error = job.stopped ? 'Stopped' : `"${job.steps[job.stepIndex].label}" failed (exit code ${code}). The log in Settings shows why.`;
      }
      if (code === 0 && job.kind === 'import') job.summary = await importSummary().catch(() => null);
      Object.assign(job, { running: false, status: code === 0 ? 'done' : 'failed', endedAt: new Date().toISOString(), exitCode: code, currentFile: null });
      logLine(code === 0 ? '✔ finished' : `✖ ${job.error}`);
    }
    emitStatus(true);
  })().catch((e) => {
    Object.assign(job, { running: false, status: 'failed', endedAt: new Date().toISOString(), exitCode: -1, error: e.message, proc: null, activeSince: null });
    logLine(`✖ ${e.message}`);
    emitStatus(true);
  });
}

// the end of an import: what was done
async function importSummary() {
  const pool = await db();
  const one = async (sql) => (await pool.query(sql, [job.clientId])).rows[0];
  const photos = await one('SELECT count(*)::int AS n, count(analyze_error)::int AS errors FROM photos WHERE client_id = $1');
  const dups = await one(`SELECT count(DISTINCT d.group_id)::int AS groups, count(*)::int AS photos
    FROM duplicates d JOIN photos p ON p.id = d.photo_id WHERE p.client_id = $1`);
  const companions = await one('SELECT count(*)::int AS n FROM photo_companions c JOIN photos p ON p.id = c.photo_id WHERE p.client_id = $1');
  const faces = await one('SELECT count(*)::int AS n FROM faces f JOIN photos p ON p.id = f.photo_id WHERE p.client_id = $1');
  return {
    photos: photos.n, companions: companions.n, faces: faces.n,
    duplicateGroups: dups.groups, duplicatePhotos: dups.photos,
    errors: job.errorsBefore + job.stepErrors, seconds: Math.round(activeSeconds()),
    bytes: job.prescan?.bytes_total ?? null,
  };
}

// the steps of an import of `folder` (client id known after the scan step)
function importTasks(folder, clientName) {
  const client = () => ['--client', String(job.clientId)];
  const tasks = IMPORT_STEPS.map((id) => {
    const s = STEPS.find((x) => x.id === id);
    if (id === 'scan') {
      return {
        id, label: s.title,
        // on Resume the client exists already: add the photos to it instead of a new client
        args: () => [s.script, folder, clientName, ...(job.clientId ? ['--client-id', String(job.clientId)] : [])],
        check: () => (job.clientId ? null : 'Could not read the new client id from scan_exif.py'),
      };
    }
    if (id === 'organize') return { id, label: s.title, args: () => [s.script, ...client(), '--clean'] };
    return { id, label: s.title, args: () => [s.script, ...client()] };
  });
  return [{ id: 'prescan', label: 'Counting the files', args: ['prescan.py', folder] }, ...tasks];
}

// one click: register the folder as a client and run every step for it (sorted folders included)
async function startImport(folderArg, nameArg) {
  const folderIn = String(folderArg || '').trim().replace(/^"(.*)"$/, '$1');
  const name = String(nameArg || '').trim();
  if (!folderIn) throw new HttpError(400, 'Pick the photo folder');
  const folder = path.resolve(folderIn);
  if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) throw new HttpError(400, 'Folder not found on this computer');
  const clientName = name || path.basename(folder);
  if (job.running) throw new HttpError(409, `"${job.title}" is still running`);

  const pool = await db();
  const paused = (await pool.query("SELECT client_name FROM import_jobs WHERE status = 'paused' LIMIT 1")).rows[0];
  if (paused) throw new HttpError(409, `The import of "${paused.client_name}" is paused. Resume or cancel it first.`);

  // photos.path comes from exiftool, which writes C:/a/b.jpg on Windows: compare with / everywhere
  const prefix = (folder.endsWith(path.sep) ? folder : folder + path.sep).replace(/\\/g, '/');
  const pathSql = process.platform === 'win32' ? "lower(replace(p.path, '\\', '/'))" : 'p.path';
  const owner = (await pool.query(`
    SELECT c.name FROM photos p JOIN clients c ON c.id = p.client_id
    WHERE starts_with(${pathSql}, $1) LIMIT 1`, [process.platform === 'win32' ? prefix.toLowerCase() : prefix])).rows[0];
  if (owner) throw new HttpError(409, `Photos in this folder were already imported as "${owner.name}". Delete that client first to import them again.`);

  const tasks = importTasks(folder, clientName);
  const importId = (await pool.query(
    'INSERT INTO import_jobs (client_name, folder, steps) VALUES ($1, $2, $3) RETURNING id',
    [clientName, folder, tasks.map((t) => t.id)],
  )).rows[0].id;
  startJob({ kind: 'import', title: `Importing ${clientName}`, clientName, folder, importId }, tasks);
}

app.post('/api/import', wrap(async (req, res) => {
  await startImport(req.body?.folder, req.body?.name);
  res.json(jobStatus());
}));

// the import to show: the one running, else the newest (paused, finished, ...)
app.get('/api/import/current', wrap(async (_req, res) => {
  if (job.kind === 'import' && job.importId && (job.running || job.status)) return res.json(jobStatus());
  const row = (await (await db()).query('SELECT * FROM import_jobs ORDER BY id DESC LIMIT 1')).rows[0];
  if (!row) return res.json(null);
  res.json(rowStatus(row));
}));

// an import_jobs row in the same shape as jobStatus() (for imports not running right now)
function rowStatus(r) {
  return {
    running: false, kind: 'import', title: `Importing ${r.client_name}`, clientId: r.client_id, clientName: r.client_name,
    importId: r.id, status: r.status, folder: r.folder, stepIndex: r.step_index, done: r.done, total: r.total,
    steps: r.steps.map((id, i) => ({ id, label: (STEPS.find((s) => s.id === id)?.title) || 'Counting the files',
      state: r.status === 'done' || i < r.step_index ? 'done' : 'waiting' })),
    prescan: r.files_total == null ? null : { files_total: r.files_total, photos_total: r.photos_total, companions_total: r.companions_total, bytes_total: r.bytes_total },
    bytesDone: r.bytes_done, bytesTotal: r.bytes_total, errors: r.errors, activeSeconds: r.active_seconds,
    summary: r.summary, error: r.error, percent: r.status === 'done' ? 100 : Math.round((r.step_index / r.steps.length) * 100),
    startedAt: r.started_at, endedAt: r.ended_at, exitCode: r.status === 'done' ? 0 : null,
  };
}

// the newest photos of an import whose preview is made (and those that failed), newest first
app.get('/api/import/:id/recent', wrap(async (req, res) => {
  const limit = Math.min(Math.max(int(req.query.limit) || 60, 1), 500);
  const pool = await db();
  const ij = (await pool.query('SELECT client_id FROM import_jobs WHERE id = $1', [int(req.params.id)])).rows[0];
  if (!ij) throw new HttpError(404, 'Import not found');
  const total = (await pool.query('SELECT count(analyzed_at)::int AS n FROM photos WHERE client_id = $1', [ij.client_id])).rows[0].n;
  const { rows } = await pool.query(`
    SELECT p.id, p.path, p.analyze_error,
      (d.photo_id IS NOT NULL OR EXISTS (SELECT 1 FROM photos q
         WHERE q.client_id = p.client_id AND q.sha256 = p.sha256 AND q.id < p.id)) AS duplicate
    FROM photos p LEFT JOIN duplicates d ON d.photo_id = p.id
    WHERE p.client_id = $1 AND p.analyzed_at IS NOT NULL
    ORDER BY p.analyzed_at DESC, p.id DESC LIMIT $2`, [ij.client_id, limit]);
  res.json({
    total,
    photos: rows.map((r) => ({
      id: r.id, name: path.basename(r.path.replace(/\\/g, '/')),
      status: r.analyze_error ? 'error' : r.duplicate ? 'duplicate' : 'done',
      ...(r.analyze_error ? { error: r.analyze_error } : {}),
    })),
  });
}));

app.post('/api/import/:id/pause', wrap(async (req, res) => {
  if (!job.running || job.kind !== 'import' || job.importId !== int(req.params.id)) throw new HttpError(400, 'This import is not running');
  job.pausing = true;
  job.proc?.kill(); // the scripts save every 20 photos and skip finished photos on Resume
  logLine('Pause requested');
  res.json({ ok: true });
}));

app.post('/api/import/:id/resume', wrap(async (req, res) => {
  const id = int(req.params.id);
  const r = (await (await db()).query('SELECT * FROM import_jobs WHERE id = $1', [id])).rows[0];
  if (!r) throw new HttpError(404, 'Import not found');
  if (r.status !== 'paused') throw new HttpError(400, `This import is ${r.status}, not paused`);
  if (job.running) throw new HttpError(409, `"${job.title}" is still running`);
  if (!fs.existsSync(r.folder)) throw new HttpError(400, `The folder is not there any more: ${r.folder}`);
  const tasks = importTasks(r.folder, r.client_name);
  const prescan = r.files_total == null ? null
    : { files_total: r.files_total, photos_total: r.photos_total, companions_total: r.companions_total, bytes_total: r.bytes_total };
  startJob({
    kind: 'import', title: `Importing ${r.client_name}`, clientName: r.client_name, clientId: r.client_id,
    folder: r.folder, importId: id, startIndex: Math.min(r.step_index, tasks.length - 1), prescan,
    bytesDone: r.bytes_done, errors: r.errors, activeSeconds: r.active_seconds, startedAt: r.started_at,
  }, tasks);
  res.json(jobStatus());
}));

app.post('/api/import/:id/cancel', wrap(async (req, res) => {
  const id = int(req.params.id);
  if (job.running && job.kind === 'import' && job.importId === id) {
    job.cancelling = true;
    job.proc?.kill();
    logLine('Cancel requested');
    return res.json({ ok: true });
  }
  const { rowCount } = await (await db()).query(
    "UPDATE import_jobs SET status = 'cancelled', error = 'Cancelled', ended_at = now(), updated_at = now() WHERE id = $1 AND status = 'paused'", [id]);
  if (!rowCount) throw new HttpError(400, 'This import is not running or paused');
  if (job.importId === id) Object.assign(job, { status: 'cancelled', error: 'Cancelled' });
  emitStatus(true);
  res.json({ ok: true });
}));

// this server stopped while an import ran (closed window, restart): that import can be resumed
db().then((p) => p.query(`UPDATE import_jobs SET status = 'paused', error = 'The web server stopped during the import',
  updated_at = now() WHERE status = 'running'`)).catch(() => { /* table not made yet, or database offline */ });

app.post('/api/clients/:id/export', wrap(async (req, res) => {
  const client = (await (await db()).query('SELECT id, name FROM clients WHERE id = $1', [int(req.params.id)])).rows[0];
  if (!client) throw new HttpError(404, 'Client not found');
  startJob(
    { kind: 'export', title: `Exporting ${client.name}`, clientId: client.id, clientName: client.name },
    [{ id: 'organize', label: 'Building sorted folder', args: ['organize_photos.py', '--client', String(client.id), '--clean'] }],
  );
  res.json(jobStatus());
}));

app.get('/api/pipeline/steps', (_req, res) => res.json({ steps: STEPS, python: PYTHON, job: jobStatus() }));

// Settings > Advanced: run one script for every client
app.post('/api/pipeline/run', wrap(async (req, res) => {
  const step = STEPS.find((s) => s.id === req.body?.step);
  if (!step) throw new HttpError(400, 'Unknown step');
  const args = [step.script];
  if (step.needsFolder) {
    const folder = String(req.body.folder || '').trim();
    if (!folder || !fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) {
      throw new HttpError(400, 'Folder not found on this computer');
    }
    args.push(path.resolve(folder));
    const client = String(req.body.client || '').trim();
    if (client) args.push(client);
  }
  if (step.canApply && req.body.apply === true) args.push('--apply');
  startJob({ kind: 'step', title: step.title }, [{ id: step.id, label: step.title, args }]);
  res.json(jobStatus());
}));

// Settings: one click runs every step. With a folder it imports that folder (like Import folder);
// without one it redoes every step for every client.
app.post('/api/pipeline/run-all', wrap(async (req, res) => {
  if (String(req.body?.folder || '').trim()) {
    await startImport(req.body.folder, req.body.client);
  } else {
    const tasks = RUN_ALL_STEPS.map((id) => {
      const s = STEPS.find((x) => x.id === id);
      // faces: --redo, as before (it skips photos already done otherwise); analyze: new photos only, as before
      const args = id === 'organize' ? [s.script, '--clean'] : id === 'faces' ? [s.script, '--redo'] : [s.script];
      return { id, label: s.title, args };
    });
    startJob({ kind: 'step', title: 'Running all steps for every client' }, tasks);
  }
  res.json(jobStatus());
}));

app.post('/api/pipeline/stop', (_req, res) => {
  if (!job.running) return res.status(400).json({ error: 'Nothing is running' });
  job.stopped = true;
  job.proc?.kill();
  logLine('Stop requested');
  res.json({ ok: true });
});

app.get('/api/pipeline/stream', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.flushHeaders();
  res.write(`event: init\ndata: ${JSON.stringify({ job: jobStatus(), log: job.log })}\n\n`);
  listeners.add(res);
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  // res (not req): in current Node, req 'close' fires as soon as the request is read
  res.on('close', () => { clearInterval(ping); listeners.delete(res); });
});

// ---------- reels: a short video from one folder of photos, with music from the internet ----------
// No songs are stored here. The music list comes from online services:
//  - Trending: Apple Music's chart of most-played songs in a country (no key needed), and
//    search for any song (iTunes Search); their 30-second previews play in the browser.
//  - Royalty-free: Openverse (no key), or Jamendo directly with a key (Settings > Music).
// The reel's VIDEO FILE IS ALWAYS SILENT. The chosen song only plays along in the app's preview
// (the browser plays the song next to the video); the song is added later in Instagram.
// The song is remembered next to the reel: reels/<client>/<name>.json.
// Reels are written to reels/<client>/<folder> - <song> - <time>.mp4.

const SETTINGS_FILE = path.join(ROOT, 'app-settings.json');
function appSettings() {
  try { return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); } catch { return {}; }
}
function saveAppSettings(next) {
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ ...appSettings(), ...next }, null, 2));
}
const jamendoId = () => process.env.JAMENDO_CLIENT_ID || appSettings().jamendoClientId || '';

// GET a JSON answer from a music service; answers are kept for 30 minutes
const musicCache = new Map();
async function getJson(url, { cache = true } = {}) {
  const hit = cache && musicCache.get(url);
  if (hit && Date.now() - hit.at < 30 * 60 * 1000) return hit.data;
  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(15000), headers: { 'User-Agent': 'PhotoSorter/1.0' } });
  } catch (e) {
    throw new HttpError(502, `Could not reach the music service. Check the internet connection. (${e.cause?.code || e.name})`);
  }
  if (!res.ok) throw new HttpError(502, `The music service answered ${res.status}`);
  const data = JSON.parse((await res.text()).trim() || '{}');
  if (cache) {
    musicCache.set(url, { at: Date.now(), data });
    if (musicCache.size > 200) musicCache.delete(musicCache.keys().next().value);
  }
  return data;
}

const country = (v) => (/^[a-z]{2}$/i.test(String(v || '')) ? String(v).toLowerCase() : 'in');
const appleTrack = (r, rank) => ({
  id: `apple:${r.trackId}`,
  source: 'apple',
  title: r.trackName,
  artist: r.artistName,
  album: r.collectionName,
  image: r.artworkUrl100,
  preview: r.previewUrl || null,
  duration: r.trackTimeMillis ? Math.round(r.trackTimeMillis / 1000) : null,
  link: r.trackViewUrl,
  rank,
  inReel: false,
});
const jamendoTrack = (r) => ({
  id: `jamendo:${r.id}`,
  source: 'jamendo',
  title: r.name,
  artist: r.artist_name,
  album: r.album_name,
  image: r.image || r.album_image,
  preview: r.audio,
  duration: r.duration,
  link: r.shareurl,
  license: r.license_ccurl,
  credit: `"${r.name}" by ${r.artist_name} (${r.license_ccurl})`,
  tags: [...(r.musicinfo?.tags?.genres || []), ...(r.musicinfo?.tags?.vartags || [])].slice(0, 4),
  inReel: true,
});
function jamendoUrl(params) {
  const id = jamendoId();
  if (!id) throw new HttpError(400, 'Add your free Jamendo key in Settings > Music first.');
  const qs = new URLSearchParams({ client_id: id, format: 'json', audioformat: 'mp32', ...params });
  return `https://api.jamendo.com/v3.0/tracks/?${qs}`;
}
async function jamendoTracks(params) {
  const data = await getJson(jamendoUrl(params));
  if (data.headers?.status !== 'success') {
    throw new HttpError(data.headers?.code === 5 ? 400 : 502, `Jamendo: ${data.headers?.error_message || 'no answer'}`);
  }
  return data.results;
}

const openverseTrack = (r) => ({
  id: `openverse:${r.id}`,
  source: 'openverse',
  title: r.title,
  artist: r.creator || '',
  album: r.audio_set?.title,
  image: r.thumbnail,
  preview: r.url,
  duration: r.duration ? Math.round(r.duration / 1000) : null,
  link: r.foreign_landing_url,
  license: `CC ${String(r.license || '').toUpperCase()} ${r.license_version || ''}`.trim(),
  licenseUrl: r.license_url,
  credit: r.attribution || `"${r.title}" by ${r.creator} (${r.license_url})`,
  tags: (r.genres || []).slice(0, 3),
  inReel: true,
});
const OPENVERSE = 'https://api.openverse.org/v1/audio/';

app.get('/api/music/status', (_req, res) => res.json({ jamendo: !!jamendoId() }));

// most-played songs now, with their 30-second previews
app.get('/api/music/trending', wrap(async (req, res) => {
  const cc = country(req.query.country);
  const chart = await getJson(`https://rss.marketingtools.apple.com/api/v2/${cc}/music/most-played/50/songs.json`);
  const ids = (chart.feed?.results || []).map((r) => r.id);
  if (!ids.length) return res.json({ tracks: [], updated: chart.feed?.updated });
  const found = await getJson(`https://itunes.apple.com/lookup?id=${ids.join(',')}&country=${cc}&entity=song`);
  const byId = new Map((found.results || []).filter((r) => r.kind === 'song').map((r) => [String(r.trackId), r]));
  const tracks = ids.map((id, i) => {
    const r = byId.get(String(id));
    const c = chart.feed.results[i];
    return r ? appleTrack(r, i + 1) : {
      id: `apple:${id}`, source: 'apple', title: c.name, artist: c.artistName, image: c.artworkUrl100,
      preview: null, duration: null, link: c.url, rank: i + 1, inReel: false,
    };
  });
  res.json({ tracks, updated: chart.feed?.updated, country: cc });
}));

// search: any song (Apple) or royalty-free music (Jamendo: text, mood/genre tag, order)
app.get('/api/music/search', wrap(async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 100);
  if (req.query.source === 'free' && !jamendoId()) {
    // royalty-free without a Jamendo key: Openverse, music only, allowed for commercial use
    const tag = String(req.query.tag || '').trim().toLowerCase();
    const term = [q, /^[a-z0-9 -]{1,30}$/.test(tag) ? tag : ''].filter(Boolean).join(' ') || 'happy';
    const qs = new URLSearchParams({ q: term, category: 'music', license_type: 'commercial', source: 'jamendo,ccmixter,freesound', page_size: '20' }); // 20 = most without an account
    const data = await getJson(`${OPENVERSE}?${qs}`);
    const tracks = (data.results || []).filter((r) => r.url && (!r.duration || r.duration >= 20000)).map(openverseTrack);
    return res.json({ tracks, via: 'openverse' });
  }
  if (req.query.source === 'jamendo' || req.query.source === 'free') {
    const order = { week: 'popularity_week', month: 'popularity_month', all: 'popularity_total', new: 'releasedate_desc' }[req.query.order] || 'popularity_week';
    const params = { limit: '40', order, include: 'musicinfo' };
    if (q) params.search = q;
    const tag = String(req.query.tag || '').trim().toLowerCase();
    if (/^[a-z0-9 -]{1,30}$/.test(tag)) params.tags = tag;
    return res.json({ tracks: (await jamendoTracks(params)).map(jamendoTrack), via: 'jamendo' });
  }
  if (!q) throw new HttpError(400, 'Type a song or artist');
  const cc = country(req.query.country);
  const data = await getJson(`https://itunes.apple.com/search?${new URLSearchParams({ term: q, country: cc, media: 'music', entity: 'song', limit: '30' })}`);
  res.json({ tracks: (data.results || []).map((r) => appleTrack(r)) });
}));

// Settings > Music: save (and check) the Jamendo key
app.post('/api/settings/jamendo', wrap(async (req, res) => {
  const id = String(req.body?.clientId || '').trim();
  if (id && !/^[A-Za-z0-9]{4,64}$/.test(id)) throw new HttpError(400, 'That does not look like a Jamendo client ID');
  if (id) {
    const qs = new URLSearchParams({ client_id: id, format: 'json', limit: '1' });
    const data = await getJson(`https://api.jamendo.com/v3.0/tracks/?${qs}`, { cache: false });
    if (data.headers?.status !== 'success') throw new HttpError(400, `Jamendo did not accept this key: ${data.headers?.error_message || 'no answer'}`);
  }
  saveAppSettings({ jamendoClientId: id });
  res.json({ ok: true, jamendo: !!jamendoId() });
}));

// a reel file inside reels/, given as "<client>/<file>.mp4"
function reelPath(rel) {
  const full = path.resolve(REELS_DIR, String(rel || ''));
  if (!full.startsWith(REELS_DIR + path.sep) || path.extname(full).toLowerCase() !== '.mp4' || !fs.existsSync(full)) {
    throw new HttpError(404, 'Reel not found');
  }
  return full;
}

// what a reel can be made from: the client's folders (labels) and people
app.get('/api/clients/:id/reel-sources', wrap(async (req, res) => {
  const pool = await db();
  const id = int(req.params.id);
  const folders = (await pool.query(`
    SELECT e.label, count(p.id)::int AS photos FROM events e JOIN photos p ON p.event_id = e.id
    WHERE e.client_id = $1 AND e.label IS NOT NULL GROUP BY e.label ORDER BY min(e.started_at), e.label`, [id])).rows;
  const people = (await pool.query(`
    SELECT f.person_cluster AS cluster, pe.name, count(DISTINCT p.id)::int AS photos
    FROM faces f JOIN photos p ON p.id = f.photo_id LEFT JOIN people pe ON pe.cluster = f.person_cluster
    WHERE p.client_id = $1 AND f.person_cluster IS NOT NULL
    GROUP BY f.person_cluster, pe.name ORDER BY count(DISTINCT p.id) DESC`, [id])).rows;
  res.json({ folders, people });
}));

// ---------- demo reels (templates): copy the rhythm of a sample reel ----------
// templates/<id>/demo.<ext> (the uploaded video), meta.json (name), and from
// ai/analyze_template.py: template.json (length, cuts, shots), audio.m4a (preview only), thumb.jpg

const VIDEO_EXT = new Set(['.mp4', '.mov', '.m4v', '.webm', '.mkv', '.avi', '.3gp']);
function readTemplate(id) {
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

app.get('/api/templates', (_req, res) => {
  const list = fs.existsSync(TEMPLATES_DIR)
    ? fs.readdirSync(TEMPLATES_DIR).map(readTemplate).filter(Boolean).sort((a, b) => String(b.created).localeCompare(String(a.created)))
    : [];
  res.json({ templates: list });
});

app.post('/api/templates/upload', express.raw({ type: () => true, limit: '400mb' }), wrap(async (req, res) => {
  const original = path.basename(String(req.query.name || 'demo.mp4'));
  const ext = path.extname(original).toLowerCase();
  if (!VIDEO_EXT.has(ext)) throw new HttpError(400, `Use a video file: ${[...VIDEO_EXT].join(', ')}`);
  if (!req.body?.length) throw new HttpError(400, 'The file is empty');
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const dir = path.join(TEMPLATES_DIR, id);
  fs.mkdirSync(dir, { recursive: true });
  const demo = path.join(dir, `demo${ext}`);
  fs.writeFileSync(demo, req.body);
  const name = String(req.query.title || '').trim().slice(0, 60) || path.parse(original).name.slice(0, 60);
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ name, created: new Date().toISOString(), file: original }, null, 2));
  try {
    await new Promise((resolve, reject) => {
      execFile(PYTHON, ['analyze_template.py', demo, dir], { cwd: AI_DIR, timeout: 5 * 60 * 1000, windowsHide: true },
        (err, stdout, stderr) => (err ? reject(new Error((stderr || stdout || err.message).trim().split('\n').pop())) : resolve()));
    });
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw new HttpError(400, `Could not read this video: ${e.message}`);
  }
  res.json({ ok: true, template: readTemplate(id) });
}));

app.patch('/api/templates/:id', wrap(async (req, res) => {
  const t = readTemplate(req.params.id);
  if (!t) throw new HttpError(404, 'Demo reel not found');
  const name = String(req.body?.name || '').trim().slice(0, 60);
  if (!name) throw new HttpError(400, 'Give it a name');
  const file = path.join(TEMPLATES_DIR, t.id, 'meta.json');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), name }, null, 2));
  res.json({ ok: true });
}));

app.delete('/api/templates/:id', wrap(async (req, res) => {
  const t = readTemplate(req.params.id);
  if (!t) throw new HttpError(404, 'Demo reel not found');
  fs.rmSync(path.join(TEMPLATES_DIR, t.id), { recursive: true, force: true });
  res.json({ ok: true });
}));

// the pictures of a demo (one per shot), to use in a reel made in the style of another demo.
// Demos uploaded before this existed get their pictures the first time they are asked for.
const framesRunning = new Map();
function templateFrames(t) {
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

app.get('/api/templates/:id/frames', wrap(async (req, res) => {
  const t = readTemplate(req.params.id);
  if (!t) throw new HttpError(404, 'Demo reel not found');
  const files = await templateFrames(t);
  res.json({ frames: files.map((f) => ({ frame: `${t.id}/${f}`, url: `/api/template-files/${t.id}/frames/${f}` })) });
}));

app.use('/api/template-files', express.static(TEMPLATES_DIR, { fallthrough: false }));

// ---------- photos of a reel: a draft the user can edit before the video is made ----------
// POST /api/reels/draft picks the photos (spread over the folder) and gives one slot per photo,
// with how long it is on screen. The page lets the user replace any photo (another photo of the
// client, or a new uploaded image) and shows a live preview; POST /api/reels then makes the video
// with exactly those photos (items).

const REEL_UPLOADS = path.join(ROOT, 'reel-uploads');
const FAV_DIR = path.join(ROOT, 'favorites');
const FADE = 0.5;       // same numbers as ai/make_reel.py
const MIN_SHOW = 2.2;
const MAX_PHOTOS = 12;

function slideshowSlots(seconds) {
  const n = Math.max(1, Math.min(MAX_PHOTOS, Math.floor((seconds - FADE) / (MIN_SHOW - FADE))));
  const show = (seconds + (n - 1) * FADE) / n;
  return Array.from({ length: n }, (_, i) => +(i === n - 1 ? show : show - FADE).toFixed(3));
}

async function folderPhotos(pool, clientId, { label, person }) {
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
async function reelInput(pool, body) {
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

app.post('/api/reels/draft', wrap(async (req, res) => {
  const pool = await db();
  const { client, seconds, pick, style } = await reelInput(pool, req.body);
  const durations = style ? style.shots : slideshowSlots(seconds);
  const draft = { mode: style ? 'demo' : 'slideshow', seconds: style ? style.length : seconds, fade: style ? 0 : FADE };
  if (!client) { // no folder: empty places, filled in the editor
    res.json({ ...draft, slots: durations.map((d) => ({ duration: d, item: null })), folderPhotos: 0 });
    return;
  }
  const photos = await folderPhotos(pool, client.id, pick);
  if (!photos.length) throw new HttpError(400, 'No photos in this folder');
  const n = durations.length;
  const chosen = photos.length <= n
    ? Array.from({ length: n }, (_, i) => photos[i % photos.length])
    : Array.from({ length: n }, (_, i) => photos[Math.floor((i * photos.length) / n)]);
  res.json({
    ...draft,
    slots: durations.map((d, i) => ({ duration: d, item: { photo: chosen[i].id } })),
    folderPhotos: photos.length,
  });
}));

// a new image for a reel (not one of the client's photos)
app.post('/api/reel-images/upload', express.raw({ type: 'image/*', limit: '80mb' }), wrap(async (req, res) => {
  if (!req.body?.length) throw new HttpError(400, 'Send a photo (JPG or PNG)');
  const ext = { 'image/png': '.png', 'image/webp': '.webp' }[req.get('content-type')] || '.jpg';
  fs.mkdirSync(REEL_UPLOADS, { recursive: true });
  const name = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}${ext}`;
  fs.writeFileSync(path.join(REEL_UPLOADS, name), req.body);
  res.json({ upload: name, url: `/api/reel-images/${name}` });
}));
app.use('/api/reel-images', express.static(REEL_UPLOADS, { fallthrough: false }));

// items from the page -> what make_reel.py reads: [{ photo: id } | { file: path }]
async function reelItems(pool, items) {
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

// ---------- favorite songs: copied from demo reels, kept in favorites/ ----------

const FAV_INDEX = path.join(FAV_DIR, 'favorites.json');
const readFavs = () => { try { return JSON.parse(fs.readFileSync(FAV_INDEX, 'utf8')); } catch { return []; } };
const saveFavs = (list) => { fs.mkdirSync(FAV_DIR, { recursive: true }); fs.writeFileSync(FAV_INDEX, JSON.stringify(list, null, 2)); };
const favTrack = (f) => ({
  id: `fav:${f.id}`, favId: f.id, source: 'favorite', title: f.title, artist: f.from ? `from demo “${f.from}”` : '',
  image: null, preview: `/api/favorite-files/${f.id}.m4a`, duration: f.duration, created: f.created,
});

app.get('/api/favorites', (_req, res) => res.json({ tracks: readFavs().map(favTrack) }));

app.post('/api/favorites/from-template/:id', wrap(async (req, res) => {
  const t = readTemplate(req.params.id);
  if (!t) throw new HttpError(404, 'Demo reel not found');
  if (!t.audio) throw new HttpError(400, 'This demo reel has no sound');
  const list = readFavs();
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  fs.mkdirSync(FAV_DIR, { recursive: true });
  fs.copyFileSync(path.join(TEMPLATES_DIR, t.id, 'audio.m4a'), path.join(FAV_DIR, `${id}.m4a`));
  const fav = { id, title: t.name, from: t.name, duration: t.length, created: new Date().toISOString() };
  saveFavs([fav, ...list]);
  res.json({ ok: true, track: favTrack(fav) });
}));

app.patch('/api/favorites/:id', wrap(async (req, res) => {
  const list = readFavs();
  const f = list.find((x) => x.id === req.params.id);
  if (!f) throw new HttpError(404, 'Song not found');
  const title = String(req.body?.title || '').trim().slice(0, 80);
  if (!title) throw new HttpError(400, 'Give it a name');
  f.title = title;
  saveFavs(list);
  res.json({ ok: true });
}));

app.delete('/api/favorites/:id', wrap(async (req, res) => {
  const list = readFavs();
  const f = list.find((x) => x.id === req.params.id);
  if (!f) throw new HttpError(404, 'Song not found');
  fs.rmSync(path.join(FAV_DIR, `${f.id}.m4a`), { force: true });
  saveFavs(list.filter((x) => x.id !== f.id));
  res.json({ ok: true });
}));
app.use('/api/favorite-files', express.static(FAV_DIR, { fallthrough: false }));

// the reel's zoom / movement, chosen in the editor: none unless it is turned on
// effect = { on, kind, strength (5-40 %), start, duration (seconds of the reel) }
const REEL_EFFECTS = ['zoom-in', 'zoom-out', 'zoom-in-out', 'pan-left', 'pan-right', 'pan-up', 'pan-down'];
function reelEffectArgs(effect) {
  if (!effect?.on) return [];
  if (!REEL_EFFECTS.includes(effect.kind)) throw new HttpError(400, 'Unknown effect');
  const num = (v, lo, hi) => Math.max(lo, Math.min(hi, Number(v) || 0));
  return ['--effect', effect.kind, '--effect-strength', String(num(effect.strength, 5, 40) / 100),
    '--effect-start', String(num(effect.start, 0, 600)), '--effect-duration', String(num(effect.duration, 0.1, 600))];
}

// Make the video. Body: { client, label | person, seconds, template?, templateSound?, items?, music?, effect? }
//  - items: the photos chosen in the editor, in order (else they are picked automatically)
//  - template + templateSound: the demo's own sound goes INTO the video, as it is
//  - music from Favorites with inVideo: that song goes into the video
//  - any other song: the video is silent; the song only plays in the app's preview
app.post('/api/reels', wrap(async (req, res) => {
  const pool = await db();
  if (job.running) throw new HttpError(409, `"${job.title}" is still running`);
  const { client, seconds, pick, style } = await reelInput(pool, req.body);
  const args = ['make_reel.py', '--seconds', String(seconds)];
  if (client) args.push('--client', String(client.id));
  if (pick?.person !== undefined) args.push('--person', String(pick.person));
  else if (pick) args.push('--label', pick.label);
  const what = !pick ? 'mix' : pick.person !== undefined ? 'person' : pick.label;
  if (style) args.push('--template', path.join(TEMPLATES_DIR, style.id));
  args.push(...reelEffectArgs(req.body?.effect));

  const items = await reelItems(pool, req.body?.items);
  if (!client && !items) throw new HttpError(400, 'Choose the pictures of the reel first');
  if (items) {
    const file = path.join(os.tmpdir(), `photo-sorter-reel-items-${Date.now()}.json`);
    fs.writeFileSync(file, JSON.stringify(items));
    args.push('--items', file);
  }

  // the song for the preview: only what the browser needs to play it again later
  const m = req.body?.music;
  const okUrl = (v) => /^(https:\/\/[^\s"']+|\/api\/(template-files\/[\w-]+\/audio|favorite-files\/[\w-]+)\.m4a)$/.test(String(v || ''));
  let music = m && m.title ? {
    id: String(m.id || '').slice(0, 80),
    title: String(m.title).slice(0, 120),
    artist: String(m.artist || '').slice(0, 120),
    preview: okUrl(m.preview) ? String(m.preview).slice(0, 500) : null,
    image: /^https:\/\/[^\s"']+$/.test(String(m.image || '')) ? String(m.image).slice(0, 500) : null,
    start: Math.max(0, Number(m.start) || 0),
    source: String(m.source || '').slice(0, 20),
  } : null;

  const fav = music?.source === 'favorite' && m.inVideo ? readFavs().find((f) => `fav:${f.id}` === music.id) : null;
  // the sound of a demo reel: of the demo whose cuts are used, or of any other demo
  const soundOf = req.body?.soundTemplate ? readTemplate(String(req.body.soundTemplate))
    : req.body?.templateSound ? style : null;
  if (req.body?.soundTemplate && !soundOf) throw new HttpError(404, 'The demo reel of this song was deleted');
  if (soundOf && !soundOf.audio) throw new HttpError(400, `“${soundOf.name}” has no sound`);
  if (soundOf) {
    args.push('--song-file', path.join(TEMPLATES_DIR, soundOf.id, 'audio.m4a'), '--raw-audio', '--start', '0',
      '--song-title', `${soundOf.name} (demo sound)`.slice(0, 60));
    music = { id: `template:${soundOf.id}`, title: `${soundOf.name} (demo's sound)`, artist: '', preview: null, image: null, start: 0, source: 'template', inVideo: true };
  } else if (fav) {
    args.push('--song-file', path.join(FAV_DIR, `${fav.id}.m4a`), '--start', String(music.start), '--song-title', fav.title.slice(0, 60));
    music = { ...music, preview: null, inVideo: true };
  } else {
    args.push('--no-music', '--song-title', (music ? music.title : style ? style.name : 'no music').slice(0, 60));
  }
  startJob(
    { kind: 'reel', title: style ? `Making a reel like "${style.name}" (${what})` : `Making a ${seconds}s reel (${what}${music ? `, ${music.title}` : ''})`, clientId: client?.id ?? null, clientName: client?.name ?? 'Without client' },
    [{ id: 'reel', label: 'Making the reel', args }],
  );
  job.reelMusic = music;
  res.json(jobStatus());
}));

app.get('/api/reels', (_req, res) => {
  const out = [];
  if (fs.existsSync(REELS_DIR)) {
    for (const c of fs.readdirSync(REELS_DIR, { withFileTypes: true })) {
      if (!c.isDirectory()) continue;
      for (const f of fs.readdirSync(path.join(REELS_DIR, c.name), { withFileTypes: true })) {
        if (!f.isFile() || !f.name.toLowerCase().endsWith('.mp4')) continue;
        const full = path.join(REELS_DIR, c.name, f.name);
        const st = fs.statSync(full);
        let music = null;
        try { music = JSON.parse(fs.readFileSync(full.replace(/\.mp4$/i, '.json'), 'utf8')).music; } catch { /* no song */ }
        out.push({ file: `${c.name}/${f.name}`, client: c.name, name: f.name, size: st.size, created: st.mtime, music });
      }
    }
  }
  res.json({ reels: out.sort((a, b) => b.created - a.created), folder: REELS_DIR });
});
app.use('/api/reel-files', express.static(REELS_DIR, { fallthrough: false }));
app.post('/api/reels/reveal', wrap(async (req, res) => {
  reveal(reelPath(req.body?.file), true);
  res.json({ ok: true });
}));
app.post('/api/reels/delete', wrap(async (req, res) => {
  const full = reelPath(req.body?.file);
  fs.rmSync(full, { force: true });
  fs.rmSync(full.replace(/\.mp4$/i, '.txt'), { force: true });
  fs.rmSync(full.replace(/\.mp4$/i, '.json'), { force: true });
  res.json({ ok: true });
}));

// ---------- Infinite Zoom Reel: one continuous nested zoom through 10-20 photos ----------
// ai/zoom_layout.py works out each photo's 4:3 crop (faces kept whole) and where the next
// photo's card sits (a plain spot, away from faces); ai/infinite_zoom.py draws the video.
// The page can move any crop or card by hand; those are sent back and kept.
// Previews (270x480) go to a temp folder; the export goes to reels/<client>/ like other reels.

const ZOOM_PREVIEWS = path.join(os.tmpdir(), 'photo-sorter-zoom-previews');
const ZOOM_MUSIC = path.join(REEL_UPLOADS, 'zoom-music');
const ZOOM_MIN = 10, ZOOM_MAX = 20;
const ZOOM_AUDIO = { 'audio/mpeg': '.mp3', 'audio/mp3': '.mp3', 'audio/mp4': '.m4a', 'audio/x-m4a': '.m4a', 'audio/aac': '.aac',
  'audio/wav': '.wav', 'audio/x-wav': '.wav', 'audio/wave': '.wav', 'audio/ogg': '.ogg', 'audio/flac': '.flac', 'audio/x-flac': '.flac' };
const safeFileName = (text) => String(text).replace(/[<>:"/\\|?*]/g, '_').trim() || 'reel';

// the photos of a folder or person, with name and whether the original is still on disk
app.get('/api/zoom-reels/photos', wrap(async (req, res) => {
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
}));

// items from the page: [{ id, crop?: [fx, fy, fw], card?: [x, y] }] in reel order, checked
function zoomItems(items, { min = 2 } = {}) {
  if (!Array.isArray(items) || items.length < min) throw new HttpError(400, `Pick at least ${min} photos`);
  if (items.length > ZOOM_MAX) throw new HttpError(400, `Pick at most ${ZOOM_MAX} photos`);
  const nums = (v, n, lo, hi) => Array.isArray(v) && v.length === n && v.every((x) => Number.isFinite(Number(x)) && x >= lo && x <= hi);
  return items.map((it) => ({
    id: int(it?.id),
    ...(nums(it?.crop, 3, 0, 1) ? { crop: it.crop.map(Number) } : {}),
    ...(nums(it?.card, 2, 0, 1080) ? { card: it.card.map(Number) } : {}),
  }));
}

function runZoomLayout(items) {
  const file = path.join(os.tmpdir(), `photo-sorter-zoom-layout-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.json`);
  fs.writeFileSync(file, JSON.stringify(items));
  return new Promise((resolve, reject) => {
    execFile(PYTHON, ['zoom_layout.py', '--input', file], { cwd: AI_DIR, timeout: 2 * 60 * 1000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => {
        fs.rmSync(file, { force: true });
        if (err) return reject(new HttpError(400, (stderr || err.message).trim().split('\n').pop()));
        try { resolve(JSON.parse(stdout)); } catch { reject(new HttpError(500, 'Could not read the layout')); }
      });
  });
}

// crop and card of every photo: what the page moved by hand is kept, the rest is automatic
app.post('/api/zoom-reels/layout', wrap(async (req, res) => {
  res.json({ layout: await runZoomLayout(zoomItems(req.body?.items)) });
}));

// an optional song: kept in reel-uploads/zoom-music/
app.post('/api/zoom-reels/music', express.raw({ type: 'audio/*', limit: '80mb' }), wrap(async (req, res) => {
  const ext = ZOOM_AUDIO[String(req.get('content-type')).split(';')[0]];
  if (!ext || !req.body?.length) throw new HttpError(400, 'Choose a music file (MP3, M4A, WAV, OGG or FLAC)');
  fs.mkdirSync(ZOOM_MUSIC, { recursive: true });
  const name = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}${ext}`;
  fs.writeFileSync(path.join(ZOOM_MUSIC, name), req.body);
  res.json({ music: name });
}));

// make the preview (preview: true, 270x480) or the full video
app.post('/api/zoom-reels/render', wrap(async (req, res) => {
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
}));
app.use('/api/zoom-reels/preview-file', express.static(ZOOM_PREVIEWS, { fallthrough: false, maxAge: 0 }));

// ---------- guest photo delivery (guest_app/): the QR code guests scan with their phone ----------
// The guest app (FastAPI, port GUEST_PORT) is a separate program; this only shows its QR codes.
// The phone address comes from the running Cloudflare quick tunnel, which tells its own address on
// its local metrics port (127.0.0.1:20241-20245/quicktunnel), so the QR is right even after it changes.
const GUEST_DIR = path.join(ROOT, 'guest_app');
const GUEST_QR_DIR = path.join(GUEST_DIR, 'qr');
const GUEST_PORT = Number(process.env.GUEST_PORT || 8000);
const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

async function tunnelAddress() {
  for (let port = 20241; port <= 20245; port++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/quicktunnel`, { signal: AbortSignal.timeout(800) });
      const d = r.ok ? await r.json() : null;
      if (d?.hostname) return `https://${d.hostname}`;
    } catch { /* not this port */ }
  }
  return null;
}

async function guestAppRunning() {
  try {
    const r = await fetch(`http://127.0.0.1:${GUEST_PORT}/static/event.js`, { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch {
    return false;
  }
}

app.get('/api/guest/events', wrap(async (_req, res) => {
  const pool = await db();
  let events = [];
  try {
    events = (await pool.query(`
      SELECT e.id, e.slug, e.name, count(g.id)::int AS guests
      FROM guest_events e LEFT JOIN guest_visitors g ON g.event_id = e.id
      GROUP BY e.id ORDER BY e.created_at DESC`)).rows;
  } catch (e) {
    if (e.code !== '42P01') throw e; // 42P01: guest tables not created yet (db/guest_schema.sql)
  }
  const [tunnel, running] = await Promise.all([tunnelAddress(), guestAppRunning()]);
  res.json({ events, tunnel, guestApp: { running, local: `http://127.0.0.1:${GUEST_PORT}` } });
}));

// (re)make the QR code of an event for the tunnel's current address: guest_app/make_qr.py
app.post('/api/guest/qr', wrap(async (req, res) => {
  const slug = String(req.body?.slug || '');
  if (!SLUG_RE.test(slug)) throw new HttpError(400, 'Not a valid event');
  const base = await tunnelAddress();
  if (!base) throw new HttpError(409, 'The tunnel is not running, so phones cannot reach the guest page. Start it first.');
  await new Promise((resolve, reject) => {
    execFile(PYTHON, ['make_qr.py', slug, base], { cwd: GUEST_DIR, timeout: 60 * 1000, windowsHide: true },
      (err, stdout, stderr) => (err ? reject(new HttpError(400, (stderr || stdout || err.message).trim().split('\n').pop())) : resolve()));
  });
  res.json({ link: `${base}/event/${slug}`, image: `/api/guest/qr-files/${slug}.png?v=${Date.now()}` });
}));
app.use('/api/guest/qr-files', express.static(GUEST_QR_DIR, { fallthrough: false }));

// React app: every non-API path returns index.html and React Router picks the page
app.get(/^\/(?!api\/).*/, (_req, res) => {
  const index = path.join(CLIENT_DIST, 'index.html');
  if (fs.existsSync(index)) return res.sendFile(index);
  res.status(503).send('React app not built yet. Run "npm run build" in the web folder.');
});

app.listen(PORT, HOST, () => {
  console.log(`Photo Sorter web app: http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
  console.log(`Python for pipeline steps: ${PYTHON}`);
  // load the face models now, so the first "Search by face" does not wait for them
  setTimeout(() => {
    faceWorker ??= startFaceWorker();
    faceWorker.ready.then(() => console.log('Face search ready')).catch(() => {});
  }, 1000);
});
