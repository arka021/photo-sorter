import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, fmtNum, previewUrl } from './api.js';
import Icon from './components/Icon.jsx';
import Modal from './components/Modal.jsx';
import { Lightbox } from './components/PhotoGrid.jsx';

// One live connection to the server's job (import, export or a single step), shared by
// the whole app. `finished` goes up by one each time a job ends, so pages can reload.
// For imports it also keeps the newest imported photos (live grid): the server sends their
// ids in "photos" events; after a refresh they are loaded again from /api/import/:id/recent.
const JobContext = createContext(null);
export const useJob = () => useContext(JobContext);

const KEEP_PHOTOS = 500; // photos remembered for the grid (it shows fewer)

export function JobProvider({ children }) {
  const [job, setJob] = useState({ running: false, steps: [] });
  const [log, setLog] = useState([]);
  const [finished, setFinished] = useState(0);
  const [dialog, setDialog] = useState(null); // 'import' | 'export' | null
  const [lastImport, setLastImport] = useState(null); // newest import from the database (paused, done, ...)
  const [grid, setGrid] = useState({ importId: null, photos: [], total: 0 });

  // photos that just got their preview: add new ones at the front, update known ones
  const addPhotos = useCallback((importId, items, fresh = false) => {
    setGrid((g) => {
      const base = fresh || g.importId !== importId ? { importId, photos: [], total: 0 } : g;
      const known = new Map(base.photos.map((p) => [p.id, p]));
      let added = 0;
      for (const p of items) {
        if (!known.has(p.id)) added++;
        known.set(p.id, { ...known.get(p.id), ...p });
      }
      const newOnes = items.filter((p) => !base.photos.some((q) => q.id === p.id)).reverse();
      const photos = [...newOnes, ...base.photos.map((p) => known.get(p.id))].slice(0, KEEP_PHOTOS);
      return { importId, photos, total: base.total + (fresh ? 0 : added) };
    });
  }, []);

  const loadRecent = useCallback(async (importId) => {
    if (!importId) return;
    try {
      const r = await api(`/api/import/${importId}/recent?limit=${KEEP_PHOTOS}`);
      setGrid({ importId, photos: r.photos, total: r.total });
    } catch { /* no photos yet */ }
  }, []);

  useEffect(() => {
    const es = new EventSource('/api/pipeline/stream');
    es.addEventListener('init', (e) => {
      const d = JSON.parse(e.data);
      setJob(d.job);
      setLog(d.log);
    });
    es.addEventListener('status', (e) => {
      const next = JSON.parse(e.data);
      setJob((prev) => {
        if (next.running && !prev.running) setLog([]);
        if (!next.running && prev.running) setFinished((n) => n + 1);
        return next;
      });
    });
    es.addEventListener('log', (e) => setLog((l) => [...l, JSON.parse(e.data)]));
    es.addEventListener('photos', (e) => {
      const d = JSON.parse(e.data);
      addPhotos(d.importId, d.photos);
    });
    return () => es.close();
  }, [addPhotos]);

  // the import to show: the live one, else the newest one in the database
  const imp = job.kind === 'import' && job.importId ? job : lastImport;
  useEffect(() => {
    api('/api/import/current').then(setLastImport).catch(() => {});
  }, [finished, job.status]);
  // after a refresh, or when a step ends (duplicates found: badges change), load the grid again
  useEffect(() => { loadRecent(imp?.importId); }, [imp?.importId, imp?.stepIndex, imp?.status, loadRecent]);

  const openImport = useCallback(() => setDialog('import'), []);
  const openExport = useCallback(() => setDialog('export'), []);
  const close = useCallback(() => setDialog(null), []);

  return (
    <JobContext.Provider value={{ job, log, finished, openImport, openExport, imp, grid }}>
      {children}
      {dialog === 'import' && <ImportDialog job={job} imp={imp} grid={grid} onClose={close} />}
      {dialog === 'export' && <ExportDialog job={job} onClose={close} />}
    </JobContext.Provider>
  );
}

// ---------- import: name + folder, then every step runs on its own ----------

function ImportDialog({ job, imp, grid, onClose }) {
  const [name, setName] = useState('');
  const [folder, setFolder] = useState('');
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [fresh, setFresh] = useState(false); // "Import another folder" clicked
  // show the import (running, paused, or just finished) instead of the form
  const showProgress = !fresh && imp && (imp.running || imp.status === 'paused'
    || (['done', 'failed', 'cancelled'].includes(imp.status) && imp.endedAt && Date.now() - new Date(imp.endedAt) < 12 * 3600e3));

  const pick = async () => {
    setError(null);
    try {
      const r = await api('/api/pick-folder', { method: 'POST' });
      if (r.folder) {
        setFolder(r.folder);
        if (!name) setName(r.folder.split(/[\\/]/).filter(Boolean).pop() || '');
      }
    } catch (e) {
      setError(e.message);
    }
  };

  const start = async (e) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await api('/api/import', { method: 'POST', body: { name, folder } });
      setFresh(false);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const otherJob = job.running && job.kind !== 'import';

  return (
    <Modal onClose={onClose} width={showProgress ? 860 : 580}>
      <div className="modal-head">
        <div>
          <h2>{showProgress ? imp.clientName || 'Import a client folder' : 'Import a client folder'}</h2>
          <p className="muted">{showProgress && imp.folder ? imp.folder : 'Originals are never changed. Only small previews are made.'}</p>
        </div>
        <button className="icon-btn" onClick={onClose} aria-label={showProgress && imp.running ? 'Hide (keeps running)' : 'Close'}
          title={showProgress && imp.running ? 'Hide. Sorting keeps running.' : 'Close'}>
          <Icon name="close" />
        </button>
      </div>

      {showProgress ? <ImportProgress imp={imp} grid={grid} onClose={onClose} onNew={() => setFresh(true)} /> : (
        <form onSubmit={start} className="form">
          <label className="field">
            <span>Client name</span>
            <input autoFocus type="text" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Riya and Arjun" />
          </label>
          <label className="field">
            <span>Folder</span>
            <div className="folder-input">
              <button type="button" className="folder-btn" onClick={pick} title="Browse…"><Icon name="folder" size={17} /></button>
              <input type="text" value={folder} onChange={(e) => setFolder(e.target.value)} placeholder="D:\Photos\Riya and Arjun" />
            </div>
          </label>
          {error && <div className="form-error">{error}</div>}
          {otherJob && <div className="form-error">Wait for “{job.title}” to finish first.</div>}
          <div className="modal-actions">
            <button className="btn primary" disabled={busy || !folder.trim() || otherJob}>Start sorting</button>
          </div>
        </form>
      )}
    </Modal>
  );
}

const gb = (b) => `${(b / 1e9).toFixed(b >= 1e10 ? 1 : 2)} GB`;
function duration(s) {
  if (s == null || !Number.isFinite(s)) return '';
  s = Math.round(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  if (h) return `${h} h ${m} min`;
  if (m) return `${m} min ${sec} s`;
  return `${sec} s`;
}

function ImportProgress({ imp, grid, onClose, onNew }) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const act = async (what) => {
    if (what === 'cancel' && !window.confirm('Cancel this import? What was imported so far stays (delete the client to remove it).')) return;
    setBusy(true);
    try {
      await api(`/api/import/${imp.importId}/${what}`, { method: 'POST' });
    } catch (e) {
      alert(e.message);
    } finally {
      setBusy(false);
    }
  };

  const ps = imp.prescan;
  const step = imp.steps?.[imp.stepIndex];
  const paused = imp.status === 'paused';
  const ended = ['done', 'failed', 'cancelled'].includes(imp.status);
  const bytesLeft = imp.bytesTotal != null ? Math.max(0, imp.bytesTotal - (imp.bytesDone || 0)) : null;

  return (
    <div className="progress-view">
      <div className="progress-top">
        <span>{imp.percent}%{step && imp.running ? <span className="muted"> · {step.label}</span> : null}</span>
        <span className="muted">
          {paused ? 'Paused' : imp.status === 'cancelled' ? 'Cancelled' : imp.total ? `${fmtNum(imp.done)} / ${fmtNum(imp.total)} photos in this step` : ''}
        </span>
      </div>
      <div className={`bar ${imp.status === 'done' ? 'green' : ''}`}><div style={{ width: `${imp.percent}%` }} /></div>

      {ps && (
        <div className="muted small prescan-line">
          {fmtNum(ps.files_total)} files found: {fmtNum(ps.photos_total)} to process ({gb(ps.bytes_total)})
          {ps.companions_total ? `, ${fmtNum(ps.companions_total)} RAW files only linked to their JPG` : ''}
        </div>
      )}

      {!ended && (
        <div className="import-stats">
          <Stat label="Read" value={imp.bytesTotal ? `${gb(imp.bytesDone || 0)} of ${gb(imp.bytesTotal)}` : '–'}
            sub={bytesLeft != null && imp.bytesDone ? `${gb(bytesLeft)} left` : null} />
          <Stat label="Speed" value={imp.running && imp.photosPerSec != null
            ? (imp.mbPerSec ? `${imp.mbPerSec.toFixed(1)} MB/s` : `${imp.photosPerSec.toFixed(1)} photos/s`) : '–'}
            sub={imp.running && imp.mbPerSec && imp.photosPerSec ? `${imp.photosPerSec.toFixed(1)} photos/s` : 'last 8 seconds'} />
          <Stat label="Time left" value={imp.running && imp.etaSeconds != null ? duration(imp.etaSeconds) : '–'}
            sub={imp.running ? 'for this step' : null} />
          <Stat label="Problems" value={fmtNum(imp.errors || 0)} sub={imp.errors ? 'files not readable' : 'none'} warn={imp.errors > 0} />
        </div>
      )}
      {imp.running && imp.currentFile && <div className="muted small current-file">Now: {imp.currentFile}</div>}

      {imp.status === 'done' && imp.summary && <Summary s={imp.summary} />}

      <ul className="checklist compact">
        {imp.steps?.map((s) => (
          <li key={s.id} className={s.state}>
            <span className="tick">{s.state === 'done' && <Icon name="check" size={13} />}{s.state === 'failed' && <Icon name="close" size={12} />}</span>
            {s.label}
          </li>
        ))}
      </ul>

      {(imp.status === 'failed' || (paused && imp.error)) && (
        <div className="form-error">
          {imp.error}
          <div className="modal-actions left">
            <button className="btn" onClick={() => { onClose(); navigate('/settings#log'); }}>Show log</button>
          </div>
        </div>
      )}

      <div className="modal-actions spread">
        <div className="row-gap">
          {imp.running && <button className="btn" disabled={busy} onClick={() => act('pause')}>Pause</button>}
          {paused && <button className="btn primary" disabled={busy} onClick={() => act('resume')}>Resume</button>}
          {(imp.running || paused) && <button className="btn ghost" disabled={busy} onClick={() => act('cancel')}>Cancel</button>}
          {ended && <button className="btn ghost" onClick={onNew}>Import another folder</button>}
        </div>
        <div className="row-gap">
          {imp.clientId && <button className={`btn ${ended ? 'primary' : ''}`} onClick={() => { onClose(); navigate(`/client/${imp.clientId}`); }}>See all photos</button>}
          {imp.running && <button className="btn" onClick={onClose}>Run in background</button>}
        </div>
      </div>

      <LiveGrid imp={imp} grid={grid.importId === imp.importId ? grid : { photos: [], total: 0 }} />
    </div>
  );
}

function Stat({ label, value, sub, warn }) {
  return (
    <div className={`import-stat ${warn ? 'warn' : ''}`}>
      <div className="stat-label">{label}</div>
      <div className="import-stat-value">{value}</div>
      {sub && <div className="muted small">{sub}</div>}
    </div>
  );
}

function Summary({ s }) {
  return (
    <div className="import-summary">
      <div className="ok-dot"><Icon name="check" size={22} /></div>
      <div>
        <b>Import finished in {duration(s.seconds)}</b>
        <div className="muted">
          {fmtNum(s.photos)} photos{s.companions ? ` (+${fmtNum(s.companions)} RAW linked)` : ''}
          {s.bytes ? `, ${gb(s.bytes)} read` : ''} · {fmtNum(s.faces)} faces ·{' '}
          {s.duplicateGroups ? `${fmtNum(s.duplicateGroups)} duplicate groups (${fmtNum(s.duplicatePhotos)} photos)` : 'no duplicates'} ·{' '}
          {s.errors ? <span className="text-red">{fmtNum(s.errors)} problems</span> : 'no problems'}
        </div>
      </div>
    </div>
  );
}

// ---------- live grid: the newest imported photos ----------
// Only the newest N are in the page (the rest are dropped), images load lazily, and a photo
// only arrives once its preview file exists, so there are no broken images.

const GRID_SIZES = [30, 60, 120];
const STATUS = { done: ['Done', 'green'], duplicate: ['Duplicate', 'amber'], error: ['Error', 'red'] };
function useStored(key, initial) {
  const [v, setV] = useState(() => { try { return JSON.parse(localStorage.getItem(key)) ?? initial; } catch { return initial; } });
  useEffect(() => { localStorage.setItem(key, JSON.stringify(v)); }, [key, v]);
  return [v, setV];
}

function LiveGrid({ imp, grid }) {
  const [size, setSize] = useStored('importGridSize', 60);
  const [newestFirst, setNewestFirst] = useStored('importGridNewestFirst', true);
  const [open, setOpen] = useState(null);
  const shown = grid.photos.slice(0, size);           // newest N
  const list = newestFirst ? shown : [...shown].reverse();
  const viewable = list.filter((p) => p.status !== 'error');
  const total = imp.prescan?.photos_total;
  // the file being worked on (the name can lag one photo behind: hide it once its tile is in)
  const now = imp.running && imp.step === 'analyze' && !grid.photos.some((p) => p.name === imp.currentFile) ? imp.currentFile : null;

  return (
    <div className="live-grid">
      <div className="live-grid-head">
        <b>{total ? `${fmtNum(grid.total)} of ${fmtNum(total)} photos imported` : `${fmtNum(grid.total)} photos imported`}</b>
        <span className="grow" />
        <label className="muted small">Show
          <select value={size} onChange={(e) => setSize(Number(e.target.value))}>
            {GRID_SIZES.map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </label>
        <button className="btn small ghost" onClick={() => setNewestFirst(!newestFirst)}>
          {newestFirst ? 'Newest first' : 'Newest last'}
        </button>
      </div>
      {!list.length && !now && <div className="muted small">Photos appear here as soon as their preview is made.</div>}
      <div className="live-thumbs">
        {now && newestFirst && <WorkingTile name={now} />}
        {list.map((p) => {
          const [text, tone] = STATUS[p.status] || STATUS.done;
          return (
            <figure key={p.id} className={`live-thumb ${p.status}`} title={p.error || p.name}>
              {p.status === 'error'
                ? <div className="live-img broken"><Icon name="close" size={22} /></div>
                : <button className="live-img" onClick={() => setOpen(viewable.findIndex((v) => v.id === p.id))}>
                    <img loading="lazy" src={previewUrl(p.id)} alt={p.name} />
                  </button>}
              <figcaption>
                <span className="live-name">{p.name}</span>
                <span className={`badge ${tone}`}>{text}</span>
              </figcaption>
            </figure>
          );
        })}
        {now && !newestFirst && <WorkingTile name={now} />}
      </div>
      {open !== null && viewable[open] && (
        <Lightbox photos={viewable} index={open} onIndex={setOpen} onClose={() => setOpen(null)} />
      )}
    </div>
  );
}

function WorkingTile({ name }) {
  return (
    <figure className="live-thumb working" title={name}>
      <div className="live-img"><span className="spinner" /></div>
      <figcaption><span className="live-name">{name}</span><span className="badge purple">Processing</span></figcaption>
    </figure>
  );
}

// ---------- export: update Clients/<client>/ and show the folder tree ----------

function ExportDialog({ job, onClose }) {
  const running = job.running && job.kind === 'export';
  const done = !job.running && job.kind === 'export';
  const isPeople = (f) => f.name.includes('\\People\\') || f.name.includes('\\Backup\\');
  const folders = [...(job.result?.folders || [])].sort((a, b) => isPeople(a) - isPeople(b));
  const root = `Clients\\${folders[0]?.name.split('\\')[0] ?? ''}\\`;
  const inner = (name) => name.slice(name.indexOf('\\') + 1);

  return (
    <Modal onClose={onClose} width={500}>
      <div className="modal-head">
        <h2>{running ? 'Updating client folder' : done && job.exitCode === 0 ? 'Client folder ready' : 'Client folder'}</h2>
        <button className="icon-btn" onClick={onClose} aria-label="Close"><Icon name="close" /></button>
      </div>
      <div className="bar green"><div style={{ width: `${job.kind === 'export' ? job.percent : 0}%` }} /></div>
      <div className="tree">
        <div className="tree-root">{root}</div>
        {folders.map((f) => (
          <div key={f.name} className="tree-row">
            <span className="tree-branch">├─</span> <span className="tree-name">{inner(f.name)}\</span> <span>{fmtNum(f.files)}</span>
          </div>
        ))}
        {running && !folders.length && <div className="tree-row muted">linking {job.total ? `${fmtNum(job.done)} / ${fmtNum(job.total)}` : ''} photos…</div>}
      </div>
      {done && job.exitCode !== 0 && <div className="form-error">{job.error}</div>}
      {done && (
        <div className="modal-actions">
          <button className="btn" onClick={onClose}>Close</button>
          {job.exitCode === 0 && job.clientId && (
            <button className="btn green" onClick={() => api(`/api/clients/${job.clientId}/reveal`, { method: 'POST' }).catch((e) => alert(e.message))}>
              <Icon name="external" size={16} /> Open folder
            </button>
          )}
        </div>
      )}
    </Modal>
  );
}
