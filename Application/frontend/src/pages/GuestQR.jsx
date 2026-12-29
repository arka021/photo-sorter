import { useEffect, useState } from 'react';
import { api, useApi } from '../api.js';
import Icon from '../components/Icon.jsx';

// ---------- Guest QR: the code guests scan to find their photos (guest_app/) ----------
// Shows each guest event's QR code, made for the tunnel's current https address, or else for this
// PC's Wi-Fi address (GUEST_HOST=0.0.0.0) for phones on the same Wi-Fi (guest_app/make_qr.py). Click the code to show it full screen for phones to scan.

export default function GuestQRPage() {
  const status = useApi('/api/guest/events');
  const clients = useApi('/api/clients');
  const health = useApi('/api/health'); // where the project is on this PC
  const [slug, setSlug] = useState('');
  const [qr, setQr] = useState(null); // { link, image }
  const [making, setMaking] = useState(false);
  const [error, setError] = useState(null);
  const [big, setBig] = useState(false);

  const data = status.data;
  const events = data?.events || [];
  const guestDir = `${health.data?.root || '<project folder>'}\\Application\\guest_app`;
  const phone = data?.tunnel || data?.wifi; // where phones open the guest page

  useEffect(() => {
    if (!slug && events.length) setSlug(events[0].slug);
  }, [events, slug]);

  const make = async (s = slug) => {
    if (!s) return;
    setError(null);
    setMaking(true);
    try {
      setQr(await api('/api/guest/qr', { method: 'POST', body: { slug: s } }));
    } catch (e) {
      setQr(null);
      setError(e.message);
    } finally {
      setMaking(false);
    }
  };

  // a QR for the chosen event as soon as the phone address is known
  useEffect(() => {
    if (slug && phone) make(slug);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug, phone]);

  useEffect(() => {
    if (!big) return undefined;
    const close = (e) => { if (e.key === 'Escape') setBig(false); };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [big]);

  const copy = () => navigator.clipboard?.writeText(qr.link).catch(() => {});
  const event = events.find((e) => e.slug === slug);
  // one client = one event: only clients without one can get a new QR code
  const free = (Array.isArray(clients.data) ? clients.data : []).filter((c) => !events.some((e) => e.client_id === c.id));
  const created = (e) => { setQr(null); setSlug(e.slug); status.reload(); };

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Guest QR</h1>
          <p className="sub">Guests scan this code with their phone, take a selfie and pick their photos.</p>
        </div>
        <button className="btn" onClick={status.reload}><Icon name="search" size={16} /> Check again</button>
      </div>

      {status.loading && !data && <div className="muted">Loading…</div>}
      {status.error && <div className="form-error">{status.error.message}</div>}

      {data && (
        <div className="panel guest-status">
          <div className={`guest-dot ${data.guestApp.running ? 'ok' : 'bad'}`}>
            <b>Guest app</b>
            <span>{data.guestApp.running ? `running (${data.guestApp.local})` : 'not running'}</span>
          </div>
          <div className={`guest-dot ${data.tunnel ? 'ok' : 'bad'}`}>
            <b>Tunnel for phones</b>
            <span>{data.tunnel || 'not running'}</span>
          </div>
          <div className={`guest-dot ${data.wifi ? 'ok' : 'bad'}`}>
            <b>Same Wi-Fi</b>
            <span>{data.wifi || 'off (GUEST_HOST=0.0.0.0 in .env turns it on)'}</span>
          </div>
          {data.wifi && !data.tunnel && (
            <div className="guest-help">
              The QR code is for <b>phones on the same Wi-Fi</b> as this PC. They take the selfie with their normal camera.
              For guests anywhere, start the tunnel: <pre>cloudflared tunnel --url http://localhost:{new URL(data.guestApp.local).port}</pre>
            </div>
          )}
          {(!data.guestApp.running || !phone) && (
            <div className="guest-help">
              <b>Start what is missing</b> (each line in its own PowerShell window), keep the windows open, then press <i>Check again</i>:
              {!data.guestApp.running && <pre>{`cd "${guestDir}"; ..\\ai\\venv\\Scripts\\python.exe main.py`}</pre>}
              {!phone && <pre>cloudflared tunnel --url http://localhost:{new URL(data.guestApp.local).port}</pre>}
            </div>
          )}
        </div>
      )}

      {data && free.length > 0 && <NewEvent clients={free} onCreated={created} />}

      {data && events.length === 0 && (
        <div className="empty">No guest events yet. Make one for a client above.</div>
      )}

      {events.length > 0 && (
        <div className="panel guest-qr">
          <div className="guest-qr-side">
            <label className="field">
              <span>Event</span>
              <select value={slug} onChange={(e) => setSlug(e.target.value)}>
                {events.map((e) => <option key={e.slug} value={e.slug}>{e.name} ({e.slug})</option>)}
              </select>
            </label>
            {event && <div className="muted small">{event.guests} guest{event.guests === 1 ? '' : 's'} so far</div>}
            {event && (event.client_id
              ? <div className="muted small">Guests only find photos of the client <b>{event.client_name}</b>.</div>
              : <div className="form-error">This event has no client, so guests find no photos.</div>)}
            {qr && (
              <>
                <div className="field">
                  <span>Link</span>
                  <div className="guest-link mono">{qr.link}</div>
                </div>
                <div className="guest-actions">
                  <button className="btn primary" onClick={() => setBig(true)}><Icon name="qr" size={16} /> Show full screen</button>
                  <button className="btn" onClick={copy}><Icon name="copy" size={16} /> Copy link</button>
                  <a className="btn" href={qr.image} download={`${slug}-qr.png`}><Icon name="download" size={16} /> Download</a>
                  <a className="btn" href={qr.link} target="_blank" rel="noreferrer"><Icon name="external" size={16} /> Open</a>
                </div>
                <p className="muted small">{data?.tunnel
                  ? 'The tunnel address changes when the tunnel restarts; this page then makes a new code by itself.'
                  : 'Only phones on the same Wi-Fi as this PC can open this link. On another Wi-Fi the address changes; this page then makes a new code.'}</p>
              </>
            )}
            {error && <div className="form-error">{error}</div>}
          </div>
          <button className="guest-qr-img" onClick={() => qr && setBig(true)} disabled={!qr} title="Click to show full screen">
            {qr ? <img src={qr.image} alt={`QR code for ${qr.link}`} />
              : <span className="muted">{making ? 'Making the QR code…' : phone ? '' : 'Start the tunnel to get a QR code'}</span>}
          </button>
        </div>
      )}

      {big && qr && (
        <div className="guest-qr-full" onClick={() => setBig(false)} role="dialog" aria-label="QR code">
          <img src={qr.image} alt={`QR code for ${qr.link}`} />
          <div className="guest-qr-full-hint">Scan with your phone camera · click or press Esc to close</div>
        </div>
      )}
    </>
  );
}

// a guest event (and so a QR code) for a client that has none
function NewEvent({ clients, onCreated }) {
  const [clientId, setClientId] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const save = async (ev) => {
    ev.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const made = await api('/api/guest/events', { method: 'POST', body: { clientId: Number(clientId), name } });
      setClientId('');
      setName('');
      onCreated(made);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="panel guest-new" onSubmit={save}>
      <label className="field">
        <span>New QR code for client</span>
        <select value={clientId} onChange={(e) => setClientId(e.target.value)}>
          <option value="">Choose a client…</option>
          {clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
      </label>
      <label className="field">
        <span>Event name guests see</span>
        <input type="text" maxLength={100} value={name} onChange={(e) => setName(e.target.value)}
          placeholder={clients.find((c) => String(c.id) === clientId)?.name || 'e.g. Riya and Arjun'} />
      </label>
      <button className="btn primary" disabled={busy || !clientId}>{busy ? 'Making…' : 'Make QR code'}</button>
      {error && <div className="form-error">{error}</div>}
    </form>
  );
}
