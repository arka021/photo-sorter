import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, fmtNum, labelText, personName, previewUrl, useApi } from '../api.js';
import Icon from '../components/Icon.jsx';
import { useJob } from '../jobs.jsx';

// ---------- Infinite Zoom Reel ----------
// One continuous nested zoom: every photo carries the next one as a small card, and the
// camera flies into it (ai/infinite_zoom.py). Here: choose 10-20 photos, drag them into
// order, check each photo's 4:3 crop and card spot (automatic: faces kept whole, card on a
// plain spot away from faces; both can be moved by hand), speed, optional music, then a quick
// low resolution preview and the full 1080x1920 export.

const MIN = 10, MAX = 20;
const WIN_W = 1080, WIN_H = 810, CARD = 0.09, MARGIN = 0.06;   // same as ai/infinite_zoom.py
const HOLD = 0.3, ZOOM = 1.0, LAST_HOLD = 2.0;

const cropH = (fw, aspect) => fw * aspect * 0.75;              // crop height, fraction of the photo's height
// CSS background showing exactly the crop [fx, fy, fw] of a photo with this aspect
function cropStyle(id, crop, aspect) {
  const [fx, fy, fw] = crop;
  const fh = cropH(fw, aspect);
  return {
    backgroundImage: `url(${previewUrl(id)})`,
    backgroundSize: `${100 / fw}% ${100 / fh}%`,
    backgroundPosition: `${fw < 1 ? (fx / (1 - fw)) * 100 : 0}% ${fh < 1 ? (fy / (1 - fh)) * 100 : 0}%`,
  };
}
const reelSeconds = (n, speed) => (n > 1 ? (n - 1) * ((HOLD + ZOOM) / speed) + LAST_HOLD : 0);

export default function ZoomReelPage() {
  const clients = useApi('/api/clients');
  const { job } = useJob();
  const [client, setClient] = useState('');
  const [sources, setSources] = useState(null);
  const [source, setSource] = useState('');
  const [pool, setPool] = useState(null);          // photos of the folder
  const [sel, setSel] = useState([]);              // [{ id, crop?, card? }]: crop/card only when set by hand
  const [lay, setLay] = useState([]);              // layout from the server, same order as sel
  const [laying, setLaying] = useState(false);
  const [edit, setEdit] = useState(0);             // index of the photo being adjusted
  const [speed, setSpeed] = useState(1);
  const [music, setMusic] = useState(null);        // { name, file }
  const [error, setError] = useState(null);
  const [made, setMade] = useState(null);          // { preview, file }
  const asked = useRef(null);                      // 'preview' | 'export': the job this page started

  useEffect(() => { if (!client && clients.data?.[0]) setClient(String(clients.data[0].id)); }, [client, clients.data]);
  useEffect(() => {
    setSources(null); setSource('');
    if (!client) return;
    api(`/api/clients/${client}/reel-sources`).then((d) => {
      setSources(d);
      setSource(d.folders[0] ? `label:${d.folders[0].label}` : '');
    }).catch((e) => setError(e.message));
  }, [client]);
  useEffect(() => {
    setPool(null); setSel([]); setLay([]); setMade(null);
    if (!client || !source) return;
    const i = source.indexOf(':');
    const q = source.startsWith('person:') ? `person=${source.slice(i + 1)}` : `label=${encodeURIComponent(source.slice(i + 1))}`;
    api(`/api/zoom-reels/photos?client=${client}&${q}`).then((d) => setPool(d.photos)).catch((e) => setError(e.message));
  }, [client, source]);

  // layout: again whenever the photos, their order or a hand-made crop/card change
  const key = JSON.stringify(sel);
  useEffect(() => {
    if (sel.length < 2) { setLay(sel.length ? [] : []); return undefined; }
    let alive = true;
    setLaying(true);
    const t = setTimeout(() => {
      api('/api/zoom-reels/layout', { method: 'POST', body: { items: sel } })
        .then((d) => { if (alive) { setLay(d.layout); setError(null); } })
        .catch((e) => alive && setError(e.message))
        .finally(() => alive && setLaying(false));
    }, 350);
    return () => { alive = false; clearTimeout(t); };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps

  // the job this page started has finished: show the preview or the exported video
  const mine = job.kind === 'zoomreel';
  useEffect(() => {
    if (mine && !job.running && asked.current && job.zoom) {
      if (job.exitCode === 0) setMade({ ...job.zoom, n: Date.now() });
      else setError(job.error || 'The video could not be made');
      asked.current = null;
    }
  }, [mine, job.running]); // eslint-disable-line react-hooks/exhaustive-deps

  const toggle = (id) => setSel((s) => {
    if (s.some((x) => x.id === id)) return s.filter((x) => x.id !== id);
    if (s.length >= MAX) { setError(`At most ${MAX} photos`); return s; }
    return [...s, { id }];
  });
  const update = (i, change) => setSel((s) => s.map((x, k) => {
    if (k !== i) return x;
    const next = { ...x, ...change };
    for (const f of ['crop', 'card']) if (next[f] === null) delete next[f];
    return next;
  }));
  const move = (from, to) => setSel((s) => {
    if (from === to) return s;
    const a = [...s];
    const [x] = a.splice(from, 1);
    a.splice(to, 0, x);
    return a;
  });

  const ready = lay.length === sel.length && sel.length >= MIN && !laying;
  const render = async (preview) => {
    setError(null);
    if (sel.length < MIN) { setError(`Pick at least ${MIN} photos (${sel.length} now)`); return; }
    try {
      asked.current = preview ? 'preview' : 'export';
      // the layout exactly as shown: every crop and card is sent, so the video matches the page
      const items = lay.map((l) => ({ id: l.id, crop: l.crop, ...(l.card ? { card: l.card } : {}) }));
      const label = source.startsWith('label:') ? source.slice(6) : personName(sources?.people.find((p) => `person:${p.cluster}` === source));
      await api('/api/zoom-reels/render', { method: 'POST', body: { client, items, speed, music: music?.file, preview, folder: label } });
    } catch (e) {
      asked.current = null;
      setError(e.message);
    }
  };
  const pickMusic = async (file) => {
    if (!file) return;
    setError(null);
    try {
      const r = await fetch('/api/zoom-reels/music', { method: 'POST', headers: { 'Content-Type': file.type || 'audio/mpeg' }, body: file });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || 'Upload failed');
      setMusic({ name: file.name, file: d.music });
    } catch (e) {
      setError(e.message);
    }
  };

  const busy = job.running;
  const editing = lay[edit] && sel[edit] ? edit : 0;

  return (
    <div className="zoom-reel">
      <div className="page-head">
        <div>
          <h1>Infinite Zoom Reel</h1>
          <p className="muted">Each photo holds the next one as a small card; the camera flies into it, photo after photo, in one continuous zoom.</p>
        </div>
      </div>

      <div className="panel zr-source">
        <label className="field">
          <span>Client</span>
          <select value={client} onChange={(e) => setClient(e.target.value)}>
            {clients.data?.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </label>
        <label className="field">
          <span>Folder or person</span>
          <select value={source} onChange={(e) => setSource(e.target.value)} disabled={!sources}>
            {sources?.folders.length > 0 && (
              <optgroup label="Folders">
                {sources.folders.map((f) => <option key={f.label} value={`label:${f.label}`}>{labelText(f.label)} ({fmtNum(f.photos)})</option>)}
              </optgroup>
            )}
            {sources?.people.length > 0 && (
              <optgroup label="People">
                {sources.people.map((p) => <option key={p.cluster} value={`person:${p.cluster}`}>{personName(p)} ({fmtNum(p.photos)})</option>)}
              </optgroup>
            )}
          </select>
        </label>
      </div>

      {pool && (
        <div className="panel">
          <div className="zr-head">
            <h3>Pick {MIN} to {MAX} photos</h3>
            <span className={`badge ${sel.length >= MIN ? 'green' : 'grey'}`}>{sel.length} picked</span>
            {sel.length > 0 && <button className="btn small ghost" onClick={() => setSel([])}>Clear</button>}
          </div>
          <div className="zr-pool">
            {pool.map((p) => {
              const n = sel.findIndex((x) => x.id === p.id);
              return (
                <button key={p.id} className={`zr-thumb ${n >= 0 ? 'on' : ''}`} onClick={() => toggle(p.id)} title={p.name}>
                  <img loading="lazy" src={previewUrl(p.id)} alt="" />
                  {n >= 0 && <span className="zr-n">{n + 1}</span>}
                  {!p.original && <span className="zr-warn" title="The original is no longer on this PC: only the small preview can be used, so this photo will look soft">small only</span>}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {sel.length > 0 && (
        <div className="panel">
          <div className="zr-head">
            <h3>Order</h3>
            <span className="muted small">Drag to reorder. Click a photo to adjust its crop and card below.</span>
          </div>
          <div className="zr-order">
            {sel.map((x, i) => (
              <div key={x.id} className={`zr-item ${i === editing ? 'on' : ''}`} draggable
                onDragStart={(e) => e.dataTransfer.setData('text/plain', String(i))}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => { e.preventDefault(); move(Number(e.dataTransfer.getData('text/plain')), i); }}
                onClick={() => setEdit(i)}>
                <div className="zr-item-img" style={lay[i] ? cropStyle(x.id, lay[i].crop, lay[i].aspect) : { backgroundImage: `url(${previewUrl(x.id)})` }} />
                <span className="zr-n">{i + 1}</span>
                {lay[i]?.cut_faces > 0 && <span className="zr-warn">cuts {lay[i].cut_faces} face{lay[i].cut_faces > 1 ? 's' : ''}</span>}
                <button className="zr-x" title="Remove" onClick={(e) => { e.stopPropagation(); toggle(x.id); }}><Icon name="close" size={12} /></button>
              </div>
            ))}
          </div>
        </div>
      )}

      {lay[editing] && sel[editing] && (
        <PhotoAdjust n={editing} total={sel.length} item={lay[editing]} next={lay[editing + 1]}
          manual={sel[editing]} onChange={(change) => update(editing, change)} busy={laying} />
      )}

      {sel.length > 0 && (
        <div className="panel zr-options">
          <label className="effect-slider">
            <span>Speed <b>{speed.toFixed(2).replace(/0$/, '')}×</b> · about {Math.round(reelSeconds(sel.length, speed))} s for {sel.length} photos</span>
            <input type="range" min="0.5" max="2" step="0.05" value={speed} onChange={(e) => setSpeed(Number(e.target.value))} />
          </label>
          <div className="field">
            <span>Music <span className="muted small">(optional)</span></span>
            {music ? (
              <div className="row-gap">
                <span className="chip"><Icon name="music" size={14} /> {music.name}</span>
                <button className="btn small ghost" onClick={() => setMusic(null)}>Remove</button>
              </div>
            ) : (
              <label className="btn small zr-file">
                <Icon name="music" size={14} /> Choose a music file
                <input type="file" accept="audio/*" onChange={(e) => pickMusic(e.target.files?.[0])} />
              </label>
            )}
          </div>
        </div>
      )}

      {error && <div className="form-error">{error}</div>}

      {sel.length > 0 && (
        <div className="reel-actions">
          <button className="btn" disabled={busy || !ready} onClick={() => render(true)}>
            <Icon name="play" size={16} /> {busy && asked.current === 'preview' ? 'Making preview…' : 'Preview (low resolution)'}
          </button>
          <button className="btn primary big" disabled={busy || !ready} onClick={() => render(false)}>
            <Icon name="film" size={17} /> {busy && asked.current === 'export' ? 'Exporting…' : 'Export 1080×1920'}
          </button>
          {sel.length < MIN && <span className="muted small">Pick {MIN - sel.length} more photo{MIN - sel.length > 1 ? 's' : ''}.</span>}
          {laying && <span className="muted small">Working out crops and cards…</span>}
          {busy && !mine && <span className="muted small">Wait for “{job.title}” to finish.</span>}
          {busy && mine && (
            <div className="reel-progress">
              <div className="bar"><div style={{ width: `${Math.max(3, job.total ? Math.round((job.done / job.total) * 100) : 3)}%` }} /></div>
              <span className="muted small">{job.title}</span>
            </div>
          )}
        </div>
      )}

      {made && (
        <div className="panel zr-result">
          <video key={made.n} controls autoPlay loop playsInline
            src={made.preview ? `/api/zoom-reels/preview-file/${made.file}` : `/api/reel-files/${made.file.split('/').map(encodeURIComponent).join('/')}`} />
          <div>
            <h3>{made.preview ? 'Preview (270×480)' : 'Reel ready (1080×1920)'}</h3>
            <p className="muted small">{made.preview
              ? 'A quick low resolution check. Change anything above and preview again, or export the full video.'
              : 'Saved with your other reels.'}</p>
            {!made.preview && <Link className="btn" to="/reels"><Icon name="film" size={16} /> Open Reels</Link>}
          </div>
        </div>
      )}
    </div>
  );
}

// ---------- one photo: its 4:3 crop (left) and where the next photo's card sits (right) ----------

function PhotoAdjust({ n, total, item, next, manual, onChange, busy }) {
  const [crop, setCrop] = useState(item.crop);      // shown while dragging; sent on release
  useEffect(() => { setCrop(item.crop); }, [item.crop.join()]); // eslint-disable-line react-hooks/exhaustive-deps
  const box = useRef(null);
  const drag = useRef(null);
  const fh = cropH(crop[2], item.aspect);
  const clamp = (c) => {
    const fw = Math.min(item.max_fw, Math.max(item.max_fw * 0.3, c[2]));
    const h = cropH(fw, item.aspect);
    return [Math.max(0, Math.min(1 - fw, c[0])), Math.max(0, Math.min(1 - h, c[1])), fw].map((v) => +v.toFixed(5));
  };
  const onDown = (e) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, y: e.clientY, start: crop };
  };
  const onMove = (e) => {
    if (!drag.current) return;
    const r = box.current.getBoundingClientRect();
    const d = drag.current;
    setCrop(clamp([d.start[0] + (e.clientX - d.x) / r.width, d.start[1] + (e.clientY - d.y) / r.height, d.start[2]]));
  };
  const onUp = () => {
    if (!drag.current) return;
    drag.current = null;
    onChange({ crop, card: manual.card ?? null });
  };
  const resize = (fw) => {
    const cx = crop[0] + crop[2] / 2, cy = crop[1] + fh / 2;
    const c = clamp([cx - fw / 2, cy - cropH(fw, item.aspect) / 2, fw]);
    setCrop(c);
    onChange({ crop: c, card: manual.card ?? null });
  };
  // a click on the window puts the card there (kept inside the window, MARGIN from the edges)
  const place = (e) => {
    if (!next) return;
    const r = e.currentTarget.getBoundingClientRect();
    const half = CARD / 2 + MARGIN;
    const x = Math.max(half, Math.min(1 - half, (e.clientX - r.left) / r.width));
    const y = Math.max(half * 4 / 3, Math.min(1 - half * 4 / 3, (e.clientY - r.top) / r.height));
    onChange({ card: [Math.round(x * WIN_W), Math.round(y * WIN_H)] });
  };
  const card = item.card;

  return (
    <div className="panel zr-adjust">
      <div className="zr-head">
        <h3>Photo {n + 1} of {total}: {item.name}</h3>
        {!item.original && <span className="badge amber">original missing: small preview used</span>}
        {busy && <span className="muted small">updating…</span>}
      </div>
      <div className="zr-adjust-row">
        <div className="zr-col">
          <div className="zr-label">
            <b>Crop 4:3</b> <span className="muted small">{manual.crop ? 'moved by hand' : 'automatic: faces kept whole'}</span>
            {manual.crop && <button className="btn small ghost" onClick={() => onChange({ crop: null })}>Automatic</button>}
          </div>
          <div className="zr-photo" ref={box} style={{ aspectRatio: item.aspect, width: `min(100%, ${Math.round(440 * item.aspect)}px)` }}>
            <img src={previewUrl(item.id)} alt="" draggable={false} />
            {item.faces.map((f, k) => (
              <span key={k} className="zr-face" style={{ left: `${f[0] * 100}%`, top: `${f[1] * 100}%`, width: `${f[2] * 100}%`, height: `${f[3] * 100}%` }} />
            ))}
            <div className="zr-crop" style={{ left: `${crop[0] * 100}%`, top: `${crop[1] * 100}%`, width: `${crop[2] * 100}%`, height: `${fh * 100}%` }}
              onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp} title="Drag to move the crop" />
          </div>
          <label className="effect-slider">
            <span>Crop size <b>{Math.round((crop[2] / item.max_fw) * 100)} %</b></span>
            <input type="range" min={Math.round(item.max_fw * 30)} max={Math.round(item.max_fw * 100)} value={Math.round(crop[2] * 100)}
              onChange={(e) => resize(Number(e.target.value) / 100)} />
          </label>
          {item.cut_faces > 0 && <div className="form-error small">This crop cuts {item.cut_faces} face{item.cut_faces > 1 ? 's' : ''}.</div>}
        </div>

        <div className="zr-col">
          <div className="zr-label">
            <b>Card of photo {n + 2}</b>
            {next ? (
              <span className="seg">
                <button className={!manual.card ? 'on' : ''} onClick={() => onChange({ card: null })}>Automatic</button>
                <button className={manual.card ? 'on' : ''} onClick={() => onChange({ card: card })}>Click to place</button>
              </span>
            ) : <span className="muted small">the last photo has no card (it holds 2 s)</span>}
          </div>
          <div className={`zr-window ${next && manual.card ? 'placing' : ''}`} style={cropStyle(item.id, crop, item.aspect)}
            onClick={(e) => { if (next && manual.card) place(e); }}>
            {next && card && (
              <div className="zr-card" style={{
                left: `${(card[0] / WIN_W - CARD / 2) * 100}%`, top: `${(card[1] / WIN_H - CARD / 2) * 100}%`,
                width: `${CARD * 100}%`, height: `${CARD * 100}%`, ...cropStyle(next.id, next.crop, next.aspect),
              }} />
            )}
          </div>
          <div className="muted small">{!next ? '' : manual.card
            ? 'Click anywhere on the picture to put the card there.'
            : 'Automatic: the plainest spot that touches no face.'}</div>
        </div>
      </div>
    </div>
  );
}
