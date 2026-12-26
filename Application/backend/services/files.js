// Files on disk: moving photos, links in the sorted folders, opening Explorer, sending photo files.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { db } from '../config/db.js';
import { SORTED_DIR } from '../config/paths.js';
import { int } from './http.js';

// same rule as safe_name() in ai/organize_photos.py, to find the client's sorted folder
export const safeName = (text) => String(text).replace(/[<>:"/\\|?*]/g, '_').trim() || 'unknown';

export const sortedDirOf = (name) => path.join(SORTED_DIR, safeName(name));

// a folder label is a path of one or two levels: "marriage/wedding" -> <client>/marriage/wedding
export const folderParts = (label) => String(label || 'unlabeled').split('/').map((p) => p.trim()).filter(Boolean).map(safeName);

export const folderDir = (clientDir, label) => path.join(clientDir, ...(folderParts(label).length ? folderParts(label) : ['unlabeled']));

export const insideSorted = (dir) => path.dirname(dir) === SORTED_DIR;

// open a file or folder in Explorer (Finder / file manager elsewhere). Local app only.
export function reveal(target, select = false) {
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

export async function sendPhotoFile(req, res, column) {
  const { rows } = await (await db()).query(`SELECT ${column} AS file FROM photos WHERE id = $1`, [int(req.params.id)]);
  const file = rows[0]?.file;
  if (!file || !fs.existsSync(file)) return res.status(404).end();
  res.set('Cache-Control', 'private, max-age=3600');
  res.sendFile(path.resolve(file));
}

// where organize_photos.py put a photo: sorted/<client>/<folder path>/<id>_<name>, or null if not built
export function sortedPlace(photo) {
  if (!photo.client_name) return null;
  const dir = folderDir(sortedDirOf(photo.client_name), photo.label || photo.event_label);
  if (!fs.existsSync(dir)) return null;
  return { dir, file: path.join(dir, `${photo.id}_${path.basename(photo.path.replace(/\\/g, '/'))}`) };
}

export const toDate = (s) => (s ? new Date(String(s).replace(' ', 'T')) : null);

export function moveFile(src, dest) {
  try {
    fs.renameSync(src, dest);
  } catch (e) {
    if (e.code !== 'EXDEV') throw e; // another drive: copy, then remove
    fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
    fs.unlinkSync(src);
  }
}

export function listFolders(dir) {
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

// The links (or copies) of moved photos in sorted/<client>/ (organize_photos.py: <id>_<name>), so
// a person whose photos all moved has no folder left there either. Removing a link never removes a
// photo: the file itself is in the backup. A copy is removed only when it has the size of the moved
// file. Folders left empty (people/person_65, ...) are removed too. photos: [{ id, path, client_id, backup }]
export async function removeLinksOf(pool, photos) {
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

export const moveError = (e) => ({ EBUSY: 'the file is open in another program', EPERM: 'Windows refused access to the file (open or read-only?)',
  EACCES: 'no permission to move the file', ENOSPC: 'the disk is full', EXDEV: 'could not copy to the backup drive' }[e.code] || e.message);

// After Restore: the photo's links in sorted/<client>/ again (its folder and people/<name>/), as
// organize_photos.py makes them, but only if that client was exported already.
export async function relinkPhoto(pool, id) {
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
