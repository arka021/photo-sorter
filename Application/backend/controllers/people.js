// People (face clusters) and their names: request handlers (the routes are in routes/people.js).
import { db, pool } from '../config/db.js';
import { int, wrap } from '../services/http.js';
import { syncClientFolder } from '../services/clientFolders.js';

export const getPeople = wrap(async (req, res) => {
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
});

export const putPeopleByCluster = wrap(async (req, res) => {
  const cluster = int(req.params.cluster);
  const name = String(req.body?.name ?? '').trim();
  const pool = await db();
  if (name) {
    await pool.query(`INSERT INTO people (cluster, name) VALUES ($1, $2)
                      ON CONFLICT (cluster) DO UPDATE SET name = EXCLUDED.name`, [cluster, name]);
  } else {
    await pool.query('DELETE FROM people WHERE cluster = $1', [cluster]);
  }
  const clients = (await pool.query('SELECT DISTINCT p.client_id FROM faces f JOIN photos p ON p.id = f.photo_id WHERE f.person_cluster = $1', [cluster])).rows;
  for (const c of clients) syncClientFolder(c.client_id); // People/<name>/ in Clients/<Client>/
  res.json({ ok: true, cluster, name: name || null });
});
