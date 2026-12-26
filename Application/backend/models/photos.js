// Moving a photo to another event folder (database row and its links in the sorted folder).
import fs from 'node:fs';
import path from 'node:path';

import { folderDir, insideSorted, sortedDirOf } from '../services/files.js';
import { HttpError } from '../services/http.js';

// Move a photo to another folder (event label) of its client: into the client's event with
// that label (the one closest in time), or a new event with that label. If the sorted folder
// was already built, its link there moves too, so sorted/<client>/ matches straight away.
// The photo is marked as moved by hand: sorting again never takes it out (photos.folder_manual).
export async function movePhoto(pool, id, label) {
  const photo = (await pool.query(`
    SELECT p.id, p.path, p.client_id, p.event_id, p.taken_at, c.name AS client_name, e.label AS old_label
    FROM photos p LEFT JOIN clients c ON c.id = p.client_id LEFT JOIN events e ON e.id = p.event_id
    WHERE p.id = $1`, [id])).rows[0];
  if (!photo) throw new HttpError(404, 'Photo not found');

  let eventId = (await pool.query(`
    SELECT id FROM events WHERE client_id = $1 AND label = $2
    ORDER BY CASE WHEN $3::timestamp IS NULL THEN 0
                  ELSE abs(extract(epoch FROM (started_at - $3::timestamp))) END
    LIMIT 1`, [photo.client_id, label, photo.taken_at])).rows[0]?.id;
  if (!eventId) {
    eventId = (await pool.query(
      'INSERT INTO events (client_id, label, started_at, ended_at) VALUES ($1, $2, $3, $3) RETURNING id',
      [photo.client_id, label, photo.taken_at],
    )).rows[0].id;
  }
  await pool.query('UPDATE photos SET event_id = $1, folder_manual = true WHERE id = $2', [eventId, id]);
  if (photo.event_id && photo.event_id !== eventId) {
    await pool.query('DELETE FROM events e WHERE e.id = $1 AND NOT EXISTS (SELECT 1 FROM photos p WHERE p.event_id = e.id)', [photo.event_id]);
  }

  // same names as organize_photos.py: sorted/<client>/<main>/<sub>/<photo id>_<file name>
  const clientDir = photo.client_name ? sortedDirOf(photo.client_name) : null;
  if (clientDir && insideSorted(clientDir) && fs.existsSync(clientDir)) {
    const file = `${photo.id}_${path.basename(photo.path.replace(/\\/g, '/'))}`;
    const from = folderDir(clientDir, photo.old_label);
    const to = folderDir(clientDir, label);
    if (from !== to && fs.existsSync(path.join(from, file))) {
      fs.mkdirSync(to, { recursive: true });
      if (!fs.existsSync(path.join(to, file))) fs.renameSync(path.join(from, file), path.join(to, file));
      else fs.rmSync(path.join(from, file), { force: true });
      // remove folders left empty: the sub-folder, then its main folder (never the client folder)
      for (let dir = from; dir !== clientDir && dir.startsWith(clientDir + path.sep); dir = path.dirname(dir)) {
        if (fs.readdirSync(dir).length) break;
        fs.rmdirSync(dir);
      }
    }
  }
  return eventId;
}
