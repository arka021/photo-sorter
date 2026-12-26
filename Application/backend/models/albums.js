// Best Photos group and albums.
import fs from 'node:fs';
import path from 'node:path';
import { db, transaction } from '../config/db.js';
import { HttpError } from '../services/http.js';

export async function needClient(conn, id) {
  const client = (await conn.query('SELECT id, name FROM clients WHERE id = $1', [id])).rows[0];
  if (!client) throw new HttpError(404, 'Client not found');
  return client;
}

// photo ids from the browser: no repeats, all of this client
export async function clientPhotoIds(conn, clientId, input) {
  const ids = Array.isArray(input) ? [...new Set(input)] : [];
  if (!ids.length || !ids.every((id) => Number.isInteger(id) && id > 0)) throw new HttpError(400, 'Pick at least one photo');
  const { rows } = await conn.query('SELECT id FROM photos WHERE client_id = $1 AND id = ANY($2::int[])', [clientId, ids]);
  if (rows.length !== ids.length) throw new HttpError(400, 'Some photos are no longer in this client. Reload the page.');
  return ids;
}

export const withName = ({ path: file, ...p }) => ({ ...p, name: path.basename(file) });

export const ALBUM_SQL = `
  SELECT a.id, a.client_id, a.name, a.cover_photo_id, a.updated_at, a.exported_at, a.export_path,
         (SELECT count(*) FROM album_photos ap WHERE ap.album_id = a.id)::int AS photo_count,
         coalesce(a.cover_photo_id, (SELECT ap.photo_id FROM album_photos ap WHERE ap.album_id = a.id
                                     ORDER BY ap.position LIMIT 1)) AS cover
  FROM albums a`;

export const albumInfo = ({ export_path: dir, exported_at: at, updated_at: updated, ...a }) => ({
  ...a,
  folder: dir && fs.existsSync(dir) ? dir : null,
  status: !at || !dir || !fs.existsSync(dir) ? 'new' : at < updated ? 'changed' : 'exported',
});

export async function readAlbum(id) {
  const pool = await db();
  const album = (await pool.query(`${ALBUM_SQL} WHERE a.id = $1`, [id])).rows[0];
  if (!album) throw new HttpError(404, 'Album not found');
  const { rows } = await pool.query(`
    SELECT p.id, p.path FROM album_photos ap JOIN photos p ON p.id = ap.photo_id
    WHERE ap.album_id = $1 ORDER BY ap.position, p.id`, [id]);
  return { ...albumInfo(album), photos: rows.map(withName) };
}

// Create (albumId null) or change an album. Body: { name, photos: [ids in order], cover }
export async function saveAlbum(clientId, albumId, body) {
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
