// Sorted folders on disk: request handlers (the routes are in routes/sorted.js).
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { db } from '../config/db.js';
import { listFolders, sortedDirOf } from '../services/files.js';
import { wrap } from '../services/http.js';

export const getSorted = wrap(async (_req, res) => {
  const clients = (await (await db()).query('SELECT id, name FROM clients ORDER BY id DESC')).rows;
  res.json(clients.map((c) => {
    const dir = sortedDirOf(c.name);
    if (!fs.existsSync(dir)) return { ...c, path: dir, exported: false, folders: [] };
    return { ...c, path: dir, exported: true, builtAt: fs.statSync(dir).mtime, folders: listFolders(dir) };
  }));
});

// native "pick a folder" dialog (Windows). Elsewhere the folder path is typed in.
export const postPickFolder = (_req, res) => {
  if (process.platform !== 'win32') return res.status(501).json({ error: 'Type the folder path instead' });
  const script = [
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Windows.Forms',
    '$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true }',
    '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
    "$d.Description = 'Pick the photo folder'",
    "if ($d.ShowDialog($owner) -eq 'OK') { [Console]::Out.Write($d.SelectedPath) }",
  ].join('; ');
  execFile('powershell.exe', ['-NoProfile', '-STA', '-Command', script], { timeout: 10 * 60 * 1000 }, (err, stdout) => {
    if (err && !stdout) return res.status(500).json({ error: 'Could not open the folder picker. Type the path instead.' });
    res.json({ folder: String(stdout).trim() || null });
  });
};
