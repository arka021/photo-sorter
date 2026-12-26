// Files on disk: moving a file, opening Explorer, sending photo files.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { db } from '../config/db.js';

import { int } from './http.js';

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

export const moveError = (e) => ({ EBUSY: 'the file is open in another program', EPERM: 'Windows refused access to the file (open or read-only?)',
  EACCES: 'no permission to move the file', ENOSPC: 'the disk is full', EXDEV: 'could not copy to the backup drive' }[e.code] || e.message);

