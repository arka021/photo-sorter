// Jobs: import, export, pipeline steps and their progress: request handlers (the routes are in routes/jobs.js).
import fs from 'node:fs';
import path from 'node:path';
import { PYTHON } from '../config/app.js';
import { db } from '../config/db.js';
import { HttpError, int, wrap } from '../services/http.js';
import { moveAllDuplicates } from './duplicates.js';
import { RUN_ALL_STEPS, STEPS, emitStatus, importTasks, job, jobStatus, listeners, logLine, rowStatus, startImport, startJob } from '../services/jobs.js';

export const postImport = wrap(async (req, res) => {
  await startImport(req.body?.folder, req.body?.name);
  res.json(jobStatus());
});

// the import to show: the one running, else the newest (paused, finished, ...)
export const getImportCurrent = wrap(async (_req, res) => {
  if (job.kind === 'import' && job.importId && (job.running || job.status)) return res.json(jobStatus());
  const row = (await (await db()).query('SELECT * FROM import_jobs ORDER BY id DESC LIMIT 1')).rows[0];
  if (!row) return res.json(null);
  res.json(rowStatus(row));
});

// the newest photos of an import whose preview is made (and those that failed), newest first
export const getImportByIdRecent = wrap(async (req, res) => {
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
});

export const postImportByIdPause = wrap(async (req, res) => {
  if (!job.running || job.kind !== 'import' || job.importId !== int(req.params.id)) throw new HttpError(400, 'This import is not running');
  job.pausing = true;
  job.proc?.kill(); // the scripts save every 20 photos and skip finished photos on Resume
  logLine('Pause requested');
  res.json({ ok: true });
});

export const postImportByIdResume = wrap(async (req, res) => {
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
});

export const postImportByIdCancel = wrap(async (req, res) => {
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
});

export const postClientsByIdExport = wrap(async (req, res) => {
  const client = (await (await db()).query('SELECT id, name FROM clients WHERE id = $1', [int(req.params.id)])).rows[0];
  if (!client) throw new HttpError(404, 'Client not found');
  startJob(
    { kind: 'export', title: `Updating the folder of ${client.name}`, clientId: client.id, clientName: client.name },
    [{ id: 'organize', label: 'Building client folder', args: ['client_folders.py', '--client', String(client.id)] }],
  );
  res.json(jobStatus());
});

export const getPipelineSteps = (_req, res) => res.json({ steps: STEPS, python: PYTHON, job: jobStatus() });

// Settings > Advanced: run one script for every client
export const postPipelineRun = wrap(async (req, res) => {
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
  if (step.id === 'remove' && req.body.apply === true) {
    // done here, the same way as the Duplicates tab: files go to each client's Backup/Duplicate/
    // with a snapshot, so Restore works (the script only shows the plan)
    if (job.running) throw new HttpError(409, `Wait for "${job.title}" to finish first`);
    const { moved, skipped } = await moveAllDuplicates();
    return res.json({ ...jobStatus(), applied: { moved, skipped } });
  }
  startJob({ kind: 'step', title: step.title }, [{ id: step.id, label: step.title, args }]);
  res.json(jobStatus());
});

// Settings: one click runs every step. With a folder it imports that folder (like Import folder);
// without one it redoes every step for every client.
export const postPipelineRunAll = wrap(async (req, res) => {
  if (String(req.body?.folder || '').trim()) {
    await startImport(req.body.folder, req.body.client);
  } else {
    const tasks = RUN_ALL_STEPS.map((id) => {
      const s = STEPS.find((x) => x.id === id);
      // faces: --redo, as before (it skips photos already done otherwise); analyze: new photos only, as before
      const args = id === 'faces' ? [s.script, '--redo'] : [s.script];
      return { id, label: s.title, args };
    });
    startJob({ kind: 'step', title: 'Running all steps for every client' }, tasks);
  }
  res.json(jobStatus());
});

export const postPipelineStop = (_req, res) => {
  if (!job.running) return res.status(400).json({ error: 'Nothing is running' });
  job.stopped = true;
  job.proc?.kill();
  logLine('Stop requested');
  res.json({ ok: true });
};

export const getPipelineStream = (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.flushHeaders();
  res.write(`event: init\ndata: ${JSON.stringify({ job: jobStatus(), log: job.log })}\n\n`);
  listeners.add(res);
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  // res (not req): in current Node, req 'close' fires as soon as the request is read
  res.on('close', () => { clearInterval(ping); listeners.delete(res); });
};
