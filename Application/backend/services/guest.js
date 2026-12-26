// Guest photo delivery (guest_app/): its port, the tunnel address and whether it runs.
import { GUEST_APP_DIR } from '../config/paths.js';

// The guest app (FastAPI, port GUEST_PORT) is a separate program; this only shows its QR codes.
// The phone address comes from the running Cloudflare quick tunnel, which tells its own address on
// its local metrics port (127.0.0.1:20241-20245/quicktunnel), so the QR is right even after it changes.
export const GUEST_DIR = GUEST_APP_DIR;

export const GUEST_PORT = Number(process.env.GUEST_PORT || 8000);

export const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export async function tunnelAddress() {
  for (let port = 20241; port <= 20245; port++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/quicktunnel`, { signal: AbortSignal.timeout(800) });
      const d = r.ok ? await r.json() : null;
      if (d?.hostname) return `https://${d.hostname}`;
    } catch { /* not this port */ }
  }
  return null;
}

export async function guestAppRunning() {
  try {
    const r = await fetch(`http://127.0.0.1:${GUEST_PORT}/static/event.js`, { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch {
    return false;
  }
}
