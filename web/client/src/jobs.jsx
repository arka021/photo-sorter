import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, fmtNum } from './api.js';
import Icon from './components/Icon.jsx';
import Modal from './components/Modal.jsx';

// One live connection to the server's job (import, export or a single step), shared by
// the whole app. `finished` goes up by one each time a job ends, so pages can reload.
const JobContext = createContext(null);
export const useJob = () => useContext(JobContext);

export function JobProvider({ children }) {
  const [job, setJob] = useState({ running: false, steps: [] });
  const [log, setLog] = useState([]);
  const [finished, setFinished] = useState(0);
  const [dialog, setDialog] = useState(null); // 'import' | 'export' | 'auto-edit' | null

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
    return () => es.close();
  }, []);

  const openImport = useCallback(() => setDialog('import'), []);
  const openExport = useCallback(() => setDialog('export'), []);
  const openAutoEdit = useCallback(() => setDialog('auto-edit'), []);
  const close = useCallback(() => setDialog(null), []);

  return (
    <JobContext.Provider value={{ job, log, finished, openImport, openExport, openAutoEdit }}>
      {children}
      {dialog === 'import' && <ImportDialog job={job} onClose={close} />}
      {dialog === 'export' && <ExportDialog job={job} onClose={close} />}
      {dialog === 'auto-edit' && <AutoEditDialog job={job} onClose={close} />}
    </JobContext.Provider>
  );
}

function AutoEditDialog({ job, onClose }) {
  const watching = job.kind === 'auto-edit';
  return (
    <Modal onClose={onClose}>
      <div className="modal-head">Auto editing selected photos</div>
      {watching ? (
        <>
          <div className="progress"><span style={{ width: `${job.percent || 0}%` }} /></div>
          <p className="muted">{job.running ? `${job.step || 'Working'} (${job.percent || 0}%)` : (job.exitCode === 0 ? 'Finished.' : (job.error || 'Finished.'))}</p>
        </>
      ) : <p className="muted">Waiting for the job to start…</p>}
      <div className="modal-actions"><button className="btn" onClick={onClose}>Close</button></div>
    </Modal>
  );
}

// ---------- import: name + folder, then every step runs on its own ----------

function ImportDialog({ job, onClose }) {
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [folder, setFolder] = useState('');
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const watching = useRef(job.running && job.kind === 'import');
  const showProgress = job.kind === 'import' && (job.running || watching.current);

  // when the import we are watching finishes well, open the new client
  useEffect(() => {
    if (watching.current && !job.running && job.kind === 'import' && job.exitCode === 0 && job.clientId) {
      onClose();
      navigate(`/client/${job.clientId}`);
    }
  }, [job.running, job.exitCode, job.clientId, job.kind, navigate, onClose]);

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
      watching.current = true;
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const otherJob = job.running && job.kind !== 'import';

  return (
    <Modal onClose={onClose}>
      <div className="modal-head">
        <div>
          <h2>{showProgress ? job.clientName || 'Import a client folder' : 'Import a client folder'}</h2>
          <p className="muted">Originals are never changed. Only small previews are made.</p>
        </div>
        <button className="icon-btn" onClick={onClose} aria-label={showProgress && job.running ? 'Hide (keeps running)' : 'Close'}
          title={showProgress && job.running ? 'Hide. Sorting keeps running.' : 'Close'}>
          <Icon name="close" />
        </button>
      </div>

      {showProgress ? <ImportProgress job={job} onClose={onClose} /> : (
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

function ImportProgress({ job, onClose }) {
  const navigate = useNavigate();
  const count = job.total ? `${fmtNum(job.done)} / ${fmtNum(job.total)} photos` : job.photoCount ? `${fmtNum(job.photoCount)} photos` : '';
  return (
    <div className="progress-view">
      <div className="progress-top">
        <span>{job.percent}%</span>
        <span className="muted">{count}</span>
      </div>
      <div className="bar"><div style={{ width: `${job.percent}%` }} /></div>
      <ul className="checklist">
        {job.steps.map((s) => (
          <li key={s.id} className={s.state}>
            <span className="tick">{s.state === 'done' && <Icon name="check" size={13} />}{s.state === 'failed' && <Icon name="close" size={12} />}</span>
            {s.label}
          </li>
        ))}
      </ul>
      {!job.running && job.exitCode !== 0 && (
        <div className="form-error">
          {job.error}
          <div className="modal-actions left">
            <button className="btn" onClick={() => { onClose(); navigate('/settings#log'); }}>Show log</button>
            {job.clientId && <button className="btn" onClick={() => { onClose(); navigate(`/client/${job.clientId}`); }}>Open what was sorted</button>}
          </div>
        </div>
      )}
      {job.running && (
        <div className="modal-actions spread">
          <button className="btn ghost" onClick={() => api('/api/pipeline/stop', { method: 'POST' }).catch((e) => alert(e.message))}>Stop</button>
          <button className="btn" onClick={onClose}>Run in background</button>
        </div>
      )}
    </div>
  );
}

// ---------- export: build sorted/<client>/ and show the folder tree ----------

function ExportDialog({ job, onClose }) {
  const running = job.running && job.kind === 'export';
  const done = !job.running && job.kind === 'export';
  const isPeople = (f) => f.name.includes('\\people\\');
  const folders = [...(job.result?.folders || [])].sort((a, b) => isPeople(a) - isPeople(b));
  const root = `sorted\\${job.clientName ? job.clientName.replace(/[<>:"/\\|?*]/g, '_').trim() : ''}\\`;
  const inner = (name) => name.slice(name.indexOf('\\') + 1);

  return (
    <Modal onClose={onClose} width={500}>
      <div className="modal-head">
        <h2>{running ? 'Building sorted folder' : done && job.exitCode === 0 ? 'Sorted folder ready' : 'Export'}</h2>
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
