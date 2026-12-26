// Search by face: the face worker (ai/face_worker.py) and the stored fingerprints in memory.
import { spawn } from 'node:child_process';
import { PYTHON } from '../config/app.js';
import { db } from '../config/db.js';
import { AI_DIR } from '../config/paths.js';

// A photo the user gives is sent to ai/face_worker.py (same face engine as scan_faces.py),
// which returns a fingerprint per face. Each fingerprint is compared with every stored face
// (cosine similarity = dot product of unit vectors). Bands match ai/face_engine.py.
//
// A look-alike stranger can come close to ONE photo of a person, but not to all of them.
// So the score of each face is the average of:
//   - its similarity to the searched face, and
//   - its similarity to the average of the confident matches (>= SEED, which also agree with each other).
// Measured on real photos: real matches 0.81-0.94 -> 0.89+, closest strangers 0.77 -> 0.76.

export const STRONG_MATCH = 0.82;

export const POSSIBLE_MATCH = 0.70;

export const SEED = 0.80;

export let faceWorker = null;

export function startFaceWorker() {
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

export async function findFaces(file) {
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
export let faceIndex = { key: null, faces: [] };

export async function storedFaces() {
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

export const dot = (a, b) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
};

// uploaded query photos: token -> faces with fingerprints (kept for an hour, at most 20)
export const queries = new Map();

export function keepQuery(faces) {
  const token = Math.random().toString(36).slice(2) + Date.now().toString(36);
  queries.set(token, { faces, at: Date.now() });
  for (const [t, q] of queries) if (Date.now() - q.at > 3600_000 || queries.size > 20) queries.delete(t);
  return token;
}

// start the face worker now (at server start), so the first "Search by face" does not wait for it
export function warmUpFaceWorker() {
  faceWorker ??= startFaceWorker();
  faceWorker.ready.then(() => console.log('Face search ready')).catch(() => {});
}
