// Event folder names: the names ai/folder_rules.json can give, and checking a typed name.
import fs from 'node:fs';
import { FOLDER_RULES } from '../config/paths.js';
import { HttpError } from '../services/http.js';

// every folder name ai/folder_rules.json can give ("marriage/wedding", "birthday", ..., "unsorted"),
// read again when the file changes, so the folder lists match what classify_events.py makes
export let folderRules = { mtime: 0, names: [] };

export function ruleFolderNames() {
  const file = FOLDER_RULES;
  try {
    const mtime = fs.statSync(file).mtimeMs;
    if (mtime !== folderRules.mtime) {
      const rules = JSON.parse(fs.readFileSync(file, 'utf8'));
      const names = [];
      for (const [main, spec] of Object.entries(rules.categories || {})) {
        if (main.startsWith('_')) continue;
        const subs = Object.keys(spec.subs || {}).filter((k) => !k.startsWith('_'));
        if (subs.length) names.push(...subs.map((s) => `${main}/${s}`), `${main}/${rules.others || 'others'}`);
        else names.push(main);
      }
      names.push(rules.unsorted || 'unsorted');
      folderRules = { mtime, names };
    }
  } catch { /* no rules file: just the client's own folders */ }
  return folderRules.names;
}

// a folder name: "wedding", or main/sub "marriage/wedding" (two levels at most)
export function cleanLabel(v) {
  const parts = String(v ?? '').toLowerCase().split('/').map((p) => p.trim().replace(/\s+/g, ' '));
  if (!parts.join('')) throw new HttpError(400, 'Folder name is required');
  if (parts.length > 2 || parts.some((p) => !p)) throw new HttpError(400, 'Use "folder" or "main folder/sub-folder"');
  const label = parts.join('/');
  if (parts[0] === 'people' || parts[0].startsWith('review - ') || label.length > 60) {
    throw new HttpError(400, 'Choose another folder name');
  }
  return label;
}
