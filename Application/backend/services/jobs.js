// The running job: import (all steps for one client), export and single pipeline steps, run as Python child processes, with progress for the browser.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PYTHON } from '../config/app.js';
import { db, pool } from '../config/db.js';
import { AI_DIR, REELS_DIR } from '../config/paths.js';
import { HttpError } from './http.js';

export const STEPS = [
  { id: 'scan', script: 'scan_exif.py', title: 'Reading photo details', detail: 'Read EXIF (date, camera, size) of every JPG/RAW in a folder and register a client.', needsFolder: true },
  { id: 'analyze', script: 'analyze_photos.py', title: 'Making small previews', detail: 'Read each new original once: SHA-256, an upright 1600 px work copy (draft decoding), a 512 px preview and pHash from it.' },
  { id: 'duplicates', script: 'find_duplicates.py', title: 'Finding duplicates', detail: 'Inside each client: group exact copies (same SHA-256) and look-alikes (pHash distance 8 or less, multi-index hashing).' },
  { id: 'remove', script: 'remove_duplicates.py', title: 'Move all duplicates to backup', detail: 'Keep the largest file in each group, move the rest to the client\'s Backup/Duplicate folder (Restore on the Backup tab). Without Apply it only lists them.', canApply: true },
  { id: 'events', script: 'group_events.py', title: 'Grouping into events', detail: 'Split each client\'s photos into events wherever there is a gap of more than 3 hours.' },
  { id: 'classify', script: 'classify_events.py', title: 'Sorting into folders', detail: 'CLIP looks at every photo and puts it into a folder by what is in it: first the main type (marriage, travel, birthday, stage show, family, ...), then the sub-folder (marriage/gaye holud, marriage/wedding, travel/river, ...). Photos it is not sure about go into "unsorted". Folders and limits are in ai/folder_rules.json. Photos you moved by hand stay where you put them.' },
  { id: 'faces', script: 'scan_faces.py', title: 'Finding faces', detail: 'Find clear faces in the 1600 px work copy of each photo, never the original (MTCNN, 95% sure or more) and store a fingerprint (FaceNet).' },
  { id: 'cluster', script: 'cluster_faces.py', title: 'Grouping people', detail: 'Faces with similar fingerprints become the same person; two faces in one photo never do.' },
  { id: 'quality', script: 'quality_check.py', title: 'Checking blur and eyes', detail: 'Score how sharp each photo is (OpenCV) and whether eyes are closed (MediaPipe), for the Review page. Run it again after "Finding faces".' },
  { id: 'similar', script: 'group_similar.py', title: 'Picking the best photos', detail: 'Group burst shots (alike and at most 5 seconds apart) and score them: sharpness, then open eyes, then exposure. Your own "Make best" choices are kept.' },
  { id: 'organize', script: 'client_folders.py', title: 'Building client folders', detail: 'Clients/<client>/<event>/: hard links from the same drive, checked copies from another drive (free space checked first); People/<person>/ as hard links. The source files are only read.' },
];

export const IMPORT_STEPS = ['scan', 'analyze', 'duplicates', 'events', 'classify', 'faces', 'cluster', 'quality', 'similar', 'organize'];

// "Run all" in Settings for every client: everything except scan (needs a folder) and moving duplicates
export const RUN_ALL_STEPS = ['analyze', 'duplicates', 'events', 'classify', 'faces', 'cluster', 'quality', 'similar', 'organize'];

// One job at a time. Its state lives here; an IMPORT is also written to the import_jobs table
// (db/import_jobs.sql) about once a second, so a closed tab, a refresh or a restart of this
// server never loses it, and a paused import can be resumed later.
//
// The Python scripts report progress with machine-readable lines (ai/progress.py):
//   PROGRESS<TAB>{done, total, bytes, file, errors}   at most every 0.5 s
//   PHOTOS<TAB>[{id, name, status}]                    photos whose preview is on disk now
//   PRESCAN<TAB>{files_total, photos_total, ...}       before an import (ai/prescan.py)
// From these the server works out speed (average of the last few seconds) and time left.

export const job = {
  running: false, kind: null, title: null, step: null, clientId: null, clientName: null,
  steps: [], stepIndex: -1, done: 0, total: 0, photoCount: 0, result: null, error: null,
  startedAt: null, endedAt: null, exitCode: null, log: [], proc: null, stopped: false,
  // imports only
  importId: null, status: null, folder: null, prescan: null, bytesDone: 0, currentFile: null,
  errorsBefore: 0, stepErrors: 0, samples: [], activeSeconds: 0, activeSince: null,
  summary: null, pausing: false, cancelling: false, structured: false,
};

export const listeners = new Set();

export const SPEED_WINDOW_MS = 8000; // speed = average over the last 8 seconds (no jumping numbers)

export function emit(type, data) {
  const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of listeners) res.write(msg);
}

export function percent() {
  const n = job.steps.length;
  if (!n) return 0;
  if (!job.running && job.exitCode === 0) return 100;
  const finished = job.steps.filter((s) => s.state === 'done').length;
  const part = job.total ? Math.min(1, job.done / job.total) : 0;
  return Math.round(((finished + part) / n) * 100);
}

export const activeSeconds = () => job.activeSeconds + (job.activeSince ? (Date.now() - job.activeSince) / 1000 : 0);

// photos/s and MB/s over the last few seconds of this step, and the time this step still needs
export function speed() {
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

export const jobStatus = () => ({
  running: job.running, kind: job.kind, title: job.title, step: job.step,
  clientId: job.clientId, clientName: job.clientName, steps: job.steps, stepIndex: job.stepIndex,
  done: job.done, total: job.total, photoCount: job.photoCount, percent: percent(),
  result: job.result, error: job.error, startedAt: job.startedAt, endedAt: job.endedAt, exitCode: job.exitCode,
  importId: job.importId, status: job.status, folder: job.folder, prescan: job.prescan, zoom: job.zoom ? { preview: job.zoom.preview, file: job.zoom.file } : null,
  bytesDone: job.bytesDone, bytesTotal: job.prescan?.bytes_total ?? null, currentFile: job.currentFile,
  errors: job.errorsBefore + job.stepErrors, activeSeconds: activeSeconds(), summary: job.summary,
  ...speed(),
});

export let lastEmit = 0;

export function emitStatus(force = false) {
  const now = Date.now();
  if (!force && now - lastEmit < 500) return; // at most 2 updates a second
  lastEmit = now;
  emit('status', jobStatus());
  saveImport(force);
}

export function logLine(line) {
  job.log.push(line);
  if (job.log.length > 5000) job.log.splice(0, job.log.length - 5000);
  emit('log', line);
}

// ---- import_jobs table ----
export let lastSave = 0;

export function saveImport(force = false) {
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
export function readLine(line) {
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

export function runPython(args) {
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
export function startJob(meta, tasks) {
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
export async function importSummary() {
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
export function importTasks(folder, clientName) {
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
    if (id === 'organize') return { id, label: s.title, args: () => [s.script, ...client()] };
    return { id, label: s.title, args: () => [s.script, ...client()] };
  });
  return [{ id: 'prescan', label: 'Counting the files', args: ['prescan.py', folder] }, ...tasks];
}

// one click: register the folder as a client and run every step for it (sorted folders included)
export async function startImport(folderArg, nameArg) {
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

// an import_jobs row in the same shape as jobStatus() (for imports not running right now)
export function rowStatus(r) {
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

// this server stopped while an import ran (closed window, restart): that import can be resumed
db().then((p) => p.query(`UPDATE import_jobs SET status = 'paused', error = 'The web server stopped during the import',
  updated_at = now() WHERE status = 'running'`)).catch(() => { /* table not made yet, or database offline */ });
