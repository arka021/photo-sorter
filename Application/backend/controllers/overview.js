// Overview: health check and totals: request handlers (the routes are in routes/overview.js).
import { PYTHON } from '../config/app.js';
import { db } from '../config/db.js';
import { BACKUP_DIR, PREVIEW_DIR, REVIEW_BACKUP_DIR, ROOT, SIMILAR_BACKUP_DIR, SORTED_DIR } from '../config/paths.js';
import { wrap } from '../services/http.js';

export const getHealth = async (_req, res) => {
  const info = {
    python: PYTHON,
    root: ROOT,
    folders: { previews: PREVIEW_DIR, sorted: SORTED_DIR, backup: BACKUP_DIR, reviewBackup: REVIEW_BACKUP_DIR, similarBackup: SIMILAR_BACKUP_DIR },
    platform: process.platform,
  };
  try {
    await (await db()).query('SELECT 1');
    res.json({ db: true, ...info });
  } catch (e) {
    res.json({ db: false, error: e.message, ...info });
  }
};

export const getStats = wrap(async (_req, res) => {
  const { rows } = await (await db()).query(`
    SELECT (SELECT count(*) FROM clients)::int AS clients,
           (SELECT count(*) FROM photos)::int AS photos,
           (SELECT count(*) FROM duplicate_backups)::int AS backups,
           (SELECT count(DISTINCT person_cluster) FROM faces)::int AS people`);
  res.json(rows[0]);
});
