// Search by face: request handlers (the routes are in routes/faceSearch.js).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { db } from '../config/db.js';
import { POSSIBLE_MATCH, SEED, STRONG_MATCH, dot, findFaces, keepQuery, queries, storedFaces } from '../services/faceSearch.js';

import { HttpError, int, wrap } from '../services/http.js';

export const postFaceSearchUpload = wrap(async (req, res) => {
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
});

// Find a face everywhere. Body: { token, face } (an uploaded photo's face),
// { faceId } (a stored face) or { cluster } (a person: the average of their faces).
export const postFaceSearch = wrap(async (req, res) => {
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
    SELECT p.id, p.path, p.client_file, p.taken_at, c.name AS client_name, e.label AS event_label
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
        sorted_folder: p.client_file && fs.existsSync(p.client_file) ? path.dirname(p.client_file) : null, // Clients/<Client>/<Event>/
      };
    }),
  });
});
