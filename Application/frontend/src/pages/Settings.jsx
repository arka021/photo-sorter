import { useEffect, useRef, useState } from 'react';
import { api, useApi } from '../api.js';
import Loader from '../components/Loader.jsx';
import Icon from '../components/Icon.jsx';
import { useJob } from '../jobs.jsx';
import { THEMES, useTheme } from '../theme.js';

export default function SettingsPage() {
  const health = useApi('/api/health');
  const steps = useApi('/api/pipeline/steps');
  const { job, log } = useJob();
  const logRef = useRef(null);

  useEffect(() => {
    const box = logRef.current;
    if (box) box.scrollTop = box.scrollHeight;
  }, [log.length]);

  useEffect(() => {
    if (window.location.hash === '#log') document.getElementById('log')?.scrollIntoView();
  }, []);

  const status = job.running
    ? `Running: ${job.title}`
    : job.title ? `Last: ${job.title}, ${job.exitCode === 0 ? 'finished' : job.error || `exit code ${job.exitCode}`}` : 'Nothing has run yet';

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Settings</h1>
          <p className="sub">Everything runs on this PC. Nothing is uploaded.</p>
        </div>
      </div>

      <AppearancePanel />

      <MusicPanel />

      <RunAllPanel job={job} />

      <Loader state={health}>
        {(h) => (
          <div className="panel">
            <h3>This PC</h3>
            <dl className="info">
              <dt>Database</dt>
              <dd>{h.db ? <span className="badge green">Running</span> : <><span className="badge red">Not running</span> <span className="muted">Start it with “docker compose up -d” in the project folder. ({h.error})</span></>}</dd>
              <dt>Python</dt><dd className="mono">{h.python}</dd>
              <dt>Previews</dt><dd className="mono">{h.folders.previews}</dd>
              <dt>Client folders</dt><dd className="mono">{h.folders.clients}</dd>
              <dt>App data</dt><dd className="mono">{h.folders.data}</dd>
            </dl>
          </div>
        )}
      </Loader>

      <div className="panel">
        <h3>Advanced: run one step for every client</h3>
        <p className="muted small">
          “Run all steps” above runs all of these in one go. Use these only to redo a single step,
          for example after changing a setting in the <code>ai</code> scripts.
        </p>
        <Loader state={steps}>
          {({ steps: list }) => <div className="steps">{list.map((s) => <StepRow key={s.id} step={s} job={job} />)}</div>}
        </Loader>
      </div>

      <div className="panel" id="log">
        <div className="log-head">
          <h3>Log</h3>
          <span className="muted small">{status}</span>
          {job.running && (
            <button className="btn ghost" onClick={() => api('/api/pipeline/stop', { method: 'POST' }).catch((e) => alert(e.message))}>Stop</button>
          )}
        </div>
        <div className="log" ref={logRef}>{log.join('\n') || 'Empty'}</div>
      </div>
    </>
  );
}

function StepRow({ step, job }) {
  const [folder, setFolder] = useState('');
  const [client, setClient] = useState('');
  const [apply, setApply] = useState(false);

  const run = async () => {
    const body = { step: step.id };
    if (step.needsFolder) Object.assign(body, { folder, client });
    if (step.canApply) {
      body.apply = apply;
      if (apply && !confirm('Move the duplicate files of every group to each client\'s Backup\\Duplicate folder?')) return;
    }
    try {
      const r = await api('/api/pipeline/run', { method: 'POST', body });
      if (r.applied) {
        alert(`${r.applied.moved} files moved to Backup\\Duplicate.` + (r.applied.skipped.length ? `\n\nNot moved:\n${r.applied.skipped.join('\n')}` : ''));
      }
    } catch (e) {
      alert(e.message);
    }
  };

  return (
    <div className={`step ${job.running && job.kind === 'step' && job.step === step.id ? 'running' : ''}`}>
      <div>
        <div className="step-title">{step.title} <code className="muted">{step.script}</code></div>
        <div className="muted small">{step.detail}</div>
        {step.needsFolder && (
          <div className="step-extra">
            <FolderPicker folder={folder} setFolder={setFolder} onPicked={(f) => !client && setClient(baseName(f))} />
            <input type="text" placeholder="Client name (optional)" value={client} onChange={(e) => setClient(e.target.value)} />
          </div>
        )}
        {step.canApply && (
          <label className="step-extra small"><input type="checkbox" checked={apply} onChange={(e) => setApply(e.target.checked)} /> Apply (actually move files)</label>
        )}
      </div>
      <button className="btn" disabled={job.running} onClick={run}>Run</button>
    </div>
  );
}

const baseName = (f) => f.split(/[\\/]/).filter(Boolean).pop() || '';

// Browse button opens the Windows folder dialog; the path can still be typed or pasted.
function FolderPicker({ folder, setFolder, onPicked }) {
  const [busy, setBusy] = useState(false);
  const pick = async () => {
    setBusy(true);
    try {
      const r = await api('/api/pick-folder', { method: 'POST' });
      if (r.folder) {
        setFolder(r.folder);
        onPicked?.(r.folder);
      }
    } catch (e) {
      alert(e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="folder-input grow">
      <button type="button" className="folder-btn" onClick={pick} disabled={busy} title="Choose a folder…"><Icon name="folder" size={17} /></button>
      <input type="text" placeholder="Choose a folder…" value={folder} onChange={(e) => setFolder(e.target.value)} />
      <button type="button" className="btn small-btn" onClick={pick} disabled={busy}>{busy ? 'Choosing…' : 'Browse'}</button>
    </div>
  );
}

function RunAllPanel({ job }) {
  const [folder, setFolder] = useState('');
  const [client, setClient] = useState('');
  const run = async () => {
    try {
      await api('/api/pipeline/run-all', { method: 'POST', body: { folder, client } });
      document.getElementById('log')?.scrollIntoView({ behavior: 'smooth' });
    } catch (e) {
      alert(e.message);
    }
  };
  return (
    <div className="panel">
      <h3>Run all steps</h3>
      <p className="muted small">
        One click runs every step one after another: photo details, previews, duplicates, events,
        labels from what the photos show, faces, people and the client folders.
        Choose a folder to sort a new set of photos, or leave it empty to redo everything for every client.
        Duplicates are only found, never moved; confirm them on the client page.
      </p>
      <div className="step-extra">
        <FolderPicker folder={folder} setFolder={setFolder} onPicked={(f) => !client && setClient(baseName(f))} />
        <input type="text" placeholder="Name (optional)" value={client} onChange={(e) => setClient(e.target.value)} />
        <button className="btn primary" disabled={job.running} onClick={run}>
          {folder.trim() ? 'Sort this folder' : 'Run all steps'}
        </button>
      </div>
    </div>
  );
}

// the free Jamendo key, for royalty-free music in reels
function MusicPanel() {
  const status = useApi('/api/music/status');
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  useEffect(() => {
    if (window.location.hash === '#music') document.getElementById('music')?.scrollIntoView();
  }, []);
  const save = async (e) => {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    try {
      await api('/api/settings/jamendo', { method: 'POST', body: { clientId: key } });
      setMsg({ ok: true, text: key ? 'Saved. Royalty-free music is ready on the Reels page.' : 'Key removed.' });
      setKey('');
      status.reload();
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="panel" id="music">
      <h3>Music for reels</h3>
      <p className="muted small">
        Trending songs need nothing. For royalty-free music that goes into the video, make a free account at
        {' '}<b>devportal.jamendo.com</b>, create an app, and paste its <b>Client ID</b> here.
      </p>
      <form className="step-extra" onSubmit={save}>
        <span>{status.data?.jamendo ? <span className="badge green">Jamendo key saved</span> : <span className="badge grey">No Jamendo key</span>}</span>
        <input type="text" value={key} onChange={(e) => setKey(e.target.value)} placeholder="Jamendo Client ID" />
        <button className="btn primary" disabled={busy || !key.trim()}>{busy ? 'Checking…' : 'Save'}</button>
        {status.data?.jamendo && <button type="button" className="btn ghost" disabled={busy} onClick={(e) => { setKey(''); save(e); }}>Remove</button>}
      </form>
      {msg && <div className={msg.ok ? 'notice' : 'form-error'} style={{ marginTop: 10 }}>{msg.text}</div>}
    </div>
  );
}

function AppearancePanel() {
  const [theme, setTheme] = useTheme();
  return (
    <div className="panel">
      <h3>Appearance</h3>
      <div className="seg">
        {THEMES.map(([id, label]) => (
          <button key={id} className={theme === id ? 'on' : ''} onClick={() => setTheme(id)}>
            <span className={`swatch swatch-${id}`} /> {label}
          </button>
        ))}
      </div>
    </div>
  );
}
