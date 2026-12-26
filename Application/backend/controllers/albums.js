// Best Photos group and albums: request handlers (the routes are in routes/albums.js).
import path from 'node:path';
import { db, transaction } from '../config/db.js';
import { ALBUMS_DIR } from '../config/paths.js';
import { ALBUM_SQL, albumInfo, clientPhotoIds, needClient, readAlbum, saveAlbum, withName } from '../models/albums.js';
import { bestOfGroup, similarPhotos } from '../models/similar.js';
import { reveal } from '../services/files.js';
import { HttpError, int, wrap } from '../services/http.js';
import { job, jobStatus, startJob } from '../services/jobs.js';

export const getClientsByIdBestGroup = wrap(async (req, res) => {
  const pool = await db();
  const id = int(req.params.id);
  const exists = (await pool.query('SELECT 1 FROM best_groups WHERE client_id = $1', [id])).rowCount > 0;
  const { rows } = await pool.query(`
    SELECT p.id, p.path, p.taken_at, g.state FROM best_group_photos g JOIN photos p ON p.id = g.photo_id
    WHERE g.client_id = $1 ORDER BY p.taken_at NULLS LAST, p.id`, [id]);
  const photos = rows.map(withName);
  res.json({ exists, photos: photos.filter((p) => p.state !== 'removed'), removed: photos.filter((p) => p.state === 'removed') });
});

// Collect the group: the best photo of every similar group, plus single photos that are sharp
// and have open eyes (a face whose eyes could not be measured does not count as open).
// Body: { face, photo, eyes } = the limits of the Review sliders. "Keep" there means the photo
// is fine. Photos added or removed by hand stay as they are.
export const postClientsByIdBestGroupCollect = wrap(async (req, res) => {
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
});

// Add or remove by hand. Body: { ids, add: true | false }
export const postClientsByIdBestGroupPhotos = wrap(async (req, res) => {
  const id = int(req.params.id);
  await transaction(async (conn) => {
    await needClient(conn, id);
    const ids = await clientPhotoIds(conn, id, req.body?.ids);
    await conn.query('INSERT INTO best_groups (client_id) VALUES ($1) ON CONFLICT (client_id) DO UPDATE SET updated_at = now()', [id]);
    await conn.query(`INSERT INTO best_group_photos (client_id, photo_id, state) SELECT $1, unnest($2::int[]), $3
      ON CONFLICT (client_id, photo_id) DO UPDATE SET state = excluded.state`, [id, ids, req.body.add === false ? 'removed' : 'added']);
  });
  res.json({ ok: true });
});

export const getClientsByIdAlbums = wrap(async (req, res) => {
  const { rows } = await (await db()).query(`${ALBUM_SQL} WHERE a.client_id = $1 ORDER BY a.id DESC`, [int(req.params.id)]);
  res.json(rows.map(albumInfo));
});

export const getAlbumsById = wrap(async (req, res) => res.json(await readAlbum(int(req.params.id))));

export const postClientsByIdAlbums = wrap(async (req, res) => {
  res.json(await readAlbum(await saveAlbum(int(req.params.id), null, req.body)));
});

export const putAlbumsById = wrap(async (req, res) => {
  const album = await readAlbum(int(req.params.id));
  res.json(await readAlbum(await saveAlbum(album.client_id, album.id, req.body)));
});

// only the album in the app: an exported folder and the photos stay
export const deleteAlbumsById = wrap(async (req, res) => {
  if (job.running && job.kind === 'album') throw new HttpError(409, `Wait for "${job.title}" to finish first`);
  const { rowCount } = await (await db()).query('DELETE FROM albums WHERE id = $1', [int(req.params.id)]);
  if (!rowCount) throw new HttpError(404, 'Album not found');
  res.json({ ok: true });
});

export const postAlbumsByIdExport = wrap(async (req, res) => {
  const album = await readAlbum(int(req.params.id));
  const client = await needClient(await db(), album.client_id);
  startJob(
    { kind: 'album', title: `Exporting album ${album.name}`, clientId: client.id, clientName: client.name },
    [{ id: 'album', label: 'Copying photos and making the PDF', args: ['export_album.py', '--album', String(album.id)] }],
  );
  res.json(jobStatus());
});

export const postAlbumsByIdReveal = wrap(async (req, res) => {
  const { folder } = await readAlbum(int(req.params.id));
  if (!folder || !path.resolve(folder).startsWith(ALBUMS_DIR + path.sep)) throw new HttpError(404, 'Not exported yet');
  reveal(folder);
  res.json({ ok: true });
});
