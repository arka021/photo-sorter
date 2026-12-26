// Moving a photo to another event folder (database row; its file in Clients/<Client>/ follows).
import { syncClientFolder } from '../services/clientFolders.js';
import { HttpError } from '../services/http.js';

// Move a photo to another folder (event label) of its client: into the client's event with
// that label (the one closest in time), or a new event with that label. Its file in
// Clients/<Client>/<Event>/ moves to the new event folder (ai/client_folders.py).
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

  syncClientFolder(photo.client_id); // its file moves to the new event folder in Clients/<Client>/
  return eventId;
}
