// Clients/<Client>/: each client's own folder, built by ai/client_folders.py (event folders,
// People/ hard links, Backup/Similar|Duplicate|Blur). Helpers to find it, to name files without
// overwriting, and to bring it up to date after a change (People links, renamed events, empty folders).
// The source files (photos.path) are never moved or changed: only files inside Clients/ move.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PYTHON } from '../config/app.js';
import { AI_DIR, CLIENTS_DIR } from '../config/paths.js';

export const BACKUP_SUB = { similar: 'Similar', duplicates: 'Duplicate', review: 'Blur' };

export const clientDirOf = (folder) => (folder ? path.join(CLIENTS_DIR, folder) : null);
export const backupDirOf = (folder, kind) => path.join(CLIENTS_DIR, folder, 'Backup', BACKUP_SUB[kind]);

// a free file name in dir: "ARP0001.JPG", else "ARP0001 (2).JPG", ... (taken: names given out already)
export function freeName(dir, name, taken = new Set()) {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let n = 1; ; n++) {
    const file = path.join(dir, n === 1 ? name : `${stem} (${n})${ext}`);
    if (!taken.has(file.toLowerCase()) && !fs.existsSync(file)) {
      taken.add(file.toLowerCase());
      return file;
    }
  }
}

// why a photo's file in its client folder cannot be moved (null when it can)
export function fileProblem(photo) {
  if (photo.client_file && fs.existsSync(photo.client_file)) return null;
  const src = String(photo.path || '');
  if (src && fs.existsSync(src)) return 'not in the client folder yet: click "Update client folder" on the client page';
  const drive = /^[A-Za-z]:/.test(src) ? src.slice(0, 2).toUpperCase() : null;
  if (drive && !fs.existsSync(`${drive}\\`)) return `drive ${drive} is not connected, and the photo is not in the client folder yet`;
  if (!fs.existsSync(path.dirname(src))) return `folder ${path.dirname(src)} does not exist, and the photo is not in the client folder yet`;
  return 'file not found';
}

// Bring a client's folder up to date: ai/client_folders.py --client <id>. One at a time, in the
// background (the page does not wait); errors are only logged. Returns a promise of { ok, output }.
let queue = Promise.resolve();
export function syncClientFolder(clientId) {
  if (!clientId) return queue;
  const run = () => new Promise((resolve) => {
    execFile(PYTHON, ['client_folders.py', '--client', String(clientId)], {
      cwd: AI_DIR, timeout: 30 * 60 * 1000, maxBuffer: 32 * 1024 * 1024, windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    }, (err, stdout, stderr) => {
      if (err) console.error(`client folder of client ${clientId}:`, String(stderr || err.message).trim().split('\n').pop());
      resolve({ ok: !err, output: String(stdout) });
    });
  });
  queue = queue.then(run, run);
  return queue;
}

// the folders inside a client folder, for the Client folders page: events, People/<name>, Backup/<kind>
export function listClientFolder(dir) {
  const out = [];
  const files = (d) => fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isFile()).length;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const full = path.join(dir, e.name);
    if (e.name === 'People' || e.name === 'Backup') {
      for (const p of fs.readdirSync(full, { withFileTypes: true })) {
        if (p.isDirectory()) out.push({ name: `${e.name}\\${p.name}`, files: files(path.join(full, p.name)) });
      }
    } else {
      out.push({ name: e.name, files: files(full) });
    }
  }
  const rank = (n) => (n.startsWith('People\\') ? 1 : n.startsWith('Backup\\') ? 2 : 0);
  return out.sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
}
