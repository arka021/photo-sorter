// Guest photo delivery (QR codes, tunnel): request handlers (the routes are in routes/guest.js).
import { execFile } from 'node:child_process';
import { PYTHON } from '../config/app.js';
import { db } from '../config/db.js';
import { GUEST_DIR, GUEST_PORT, SLUG_RE, guestAppRunning, tunnelAddress } from '../services/guest.js';
import { HttpError, wrap } from '../services/http.js';

export const getGuestEvents = wrap(async (_req, res) => {
  const pool = await db();
  let events = [];
  try {
    events = (await pool.query(`
      SELECT e.id, e.slug, e.name, count(g.id)::int AS guests
      FROM guest_events e LEFT JOIN guest_visitors g ON g.event_id = e.id
      GROUP BY e.id ORDER BY e.created_at DESC`)).rows;
  } catch (e) {
    if (e.code !== '42P01') throw e; // 42P01: guest tables not created yet (db/guest_schema.sql)
  }
  const [tunnel, running] = await Promise.all([tunnelAddress(), guestAppRunning()]);
  res.json({ events, tunnel, guestApp: { running, local: `http://127.0.0.1:${GUEST_PORT}` } });
});

// (re)make the QR code of an event for the tunnel's current address: guest_app/make_qr.py
export const postGuestQr = wrap(async (req, res) => {
  const slug = String(req.body?.slug || '');
  if (!SLUG_RE.test(slug)) throw new HttpError(400, 'Not a valid event');
  const base = await tunnelAddress();
  if (!base) throw new HttpError(409, 'The tunnel is not running, so phones cannot reach the guest page. Start it first.');
  await new Promise((resolve, reject) => {
    execFile(PYTHON, ['make_qr.py', slug, base], { cwd: GUEST_DIR, timeout: 60 * 1000, windowsHide: true },
      (err, stdout, stderr) => (err ? reject(new HttpError(400, (stderr || stdout || err.message).trim().split('\n').pop())) : resolve()));
  });
  res.json({ link: `${base}/event/${slug}`, image: `/api/guest/qr-files/${slug}.png?v=${Date.now()}` });
});
