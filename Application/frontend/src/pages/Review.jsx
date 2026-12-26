import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api, fmtNum, plural, useApi } from '../api.js';
import Icon from '../components/Icon.jsx';
import Loader from '../components/Loader.jsx';
import Modal from '../components/Modal.jsx';
import { Lightbox, Thumb } from '../components/PhotoGrid.jsx';
import { useJob } from '../jobs.jsx';

// Blurry photos and closed eyes. The server sends the scores of every photo and this page
// applies the thresholds, so a slider works at once and nothing is scanned again.

// Whole photos need a higher limit than faces: a few sharp leaves or a watermark raise the score.
const DEFAULTS = { face: 100, photo: 300, eyes: 0.5 }; // same start values as ai/organize_photos.py
const STORE = 'review-thresholds-2'; // new name: values saved with the old default (100) are ignored
const PAGE = 120; // photos drawn at a time

export const blurParam = (limits) => `${limits.face},${limits.photo}`; // for ?blur= (see server.js)

export function useThresholds() {
  const [limits, setLimits] = useState(() => {
    try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(STORE)) }; } catch { return DEFAULTS; }
  });
  const save = (next) => {
    setLimits(next);
    try { localStorage.setItem(STORE, JSON.stringify(next)); } catch { /* still works until the page is closed */ }
  };
  return [limits, save];
}

// the photos of one tab, worst first: { found, unreadable, kept }
function sortOut(photos, tab, limits) {
  if (tab === 'blurry') {
    const byBlur = photos.filter((p) => p.blur_score !== null).sort((a, b) => a.blur_score - b.blur_score);
    return {
      found: byBlur.filter((p) => !p.keep_blurry && p.blur_score < limits[p.blur_source]),
      unreadable: [],
      kept: byBlur.filter((p) => p.keep_blurry),
    };
  }
  const byBlink = [...photos].sort((a, b) => (b.blink ?? -1) - (a.blink ?? -1));
  const closed = (p) => p.blink !== null && p.blink >= limits.eyes;
  return {
    found: byBlink.filter((p) => !p.keep_eyes && closed(p)),
    unreadable: byBlink.filter((p) => !p.keep_eyes && !closed(p) && p.unreadable > 0),
    kept: byBlink.filter((p) => p.keep_eyes),
  };
}

// Scores of one client ('' = all) sorted into the two tabs. Used by this page and by the
// Blurry tab on the client page, so both show the same photos and share the sliders.
export function useReview(client, refresh) {
  const [changed, setChanged] = useState(0);
  const [limits, setLimits] = useThresholds();
  const state = useApi(`/api/review${client ? `?client=${encodeURIComponent(client)}` : ''}`, `${refresh}-${changed}`);
  const photos = state.data?.photos;
  const lists = photos && { blurry: sortOut(photos, 'blurry', limits), eyes: sortOut(photos, 'eyes', limits) };
  return { state, lists, limits, setLimits, reload: () => setChanged((n) => n + 1) };
}

export function UncheckedNotice({ count }) {
  if (!count) return null;
  return <div className="notice">{plural(count, 'photo')} not checked yet. Run “Checking blur and eyes” in Settings.</div>;
}

export default function ReviewPage() {
  const [params, setParams] = useSearchParams();
  const tab = params.get('tab') === 'eyes' ? 'eyes' : 'blurry';
  const client = params.get('client') || '';
  const { finished } = useJob();
  const clients = useApi('/api/clients', finished);
  const { state, lists, limits, setLimits, reload } = useReview(client, finished);

  const go = (next) => {
    const all = { tab, client, ...next };
    setParams(Object.fromEntries(Object.entries(all).filter(([, v]) => v)), { replace: true });
  };

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Review</h1>
          <p className="sub">Photos that may be blurry or have closed eyes. Nothing is moved until you confirm it.</p>
        </div>
        <select className="plain-select" aria-label="Client" value={client} onChange={(e) => go({ client: e.target.value })}>
          <option value="">All clients</option>
          {(clients.data || []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
      </div>

      <Loader state={state}>
        {(data) => (
          <>
            <UncheckedNotice count={data.unchecked} />
            <div className="tabs" role="tablist">
              {[['blurry', 'Blurry'], ['eyes', 'Closed eyes']].map(([key, label]) => (
                <button key={key} role="tab" aria-selected={tab === key} className={tab === key ? 'on' : ''} onClick={() => go({ tab: key })}>
                  {label} <span className="count">{fmtNum(lists[key].found.length)}</span>
                </button>
              ))}
            </div>
            {/* key: start with nothing selected when the tab or client changes */}
            <ReviewTab key={`${tab}-${client}`} tab={tab} lists={lists[tab]} limits={limits} setLimits={setLimits} onChanged={reload} />
          </>
        )}
      </Loader>
    </>
  );
}

function Slider({ label, hint, value, min, max, step, onChange }) {
  return (
    <label className="review-slider">
      <span className="review-slider-top"><span>{label}</span><b>{value}</b></span>
      <input type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} />
      <span className="muted small">{hint}</span>
    </label>
  );
}

const scoreText = (p, tab) => {
  if (tab === 'blurry') return `Sharpness ${Math.round(p.blur_score)}${p.blur_source === 'face' ? ' (face)' : ''}`;
  return p.blink === null ? 'Eyes not measured' : `Closed ${p.blink.toFixed(2)}`;
};

export function ReviewTab({ tab, lists, limits, setLimits, onChanged }) {
  const { job } = useJob();
  const [view, setView] = useState('found');
  const [picked, setPicked] = useState(() => new Set());
  const [count, setCount] = useState(PAGE);
  const [open, setOpen] = useState(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  const list = lists[view];
  const shown = list.slice(0, count);
  // only photos on screen count as selected: moving a slider can hide a ticked photo
  const chosen = shown.filter((p) => picked.has(p.id));
  const ids = chosen.map((p) => p.id);
  const set = (key) => (value) => setLimits({ ...limits, [key]: value });

  const show = (next) => { setView(next); setPicked(new Set()); setCount(PAGE); };
  const toggle = (id) => setPicked((s) => {
    const next = new Set(s);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const send = async (url, body) => {
    setBusy(true);
    try {
      const r = await api(url, { method: 'POST', body: { tab, ...body } });
      if (r.skipped?.length) alert(`Not moved:\n${r.skipped.join('\n')}`);
      setPicked(new Set());
    } catch (e) {
      alert(e.message);
    } finally {
      setBusy(false);
      setConfirming(false);
      onChanged();
    }
  };
  const keep = (which, value = true) => send('/api/review/keep', { ids: which, keep: value });

  const views = [
    ['found', tab === 'blurry' ? 'Looks blurry' : 'Looks closed'],
    ...(tab === 'eyes' ? [['unreadable', 'Could not measure']] : []),
    ['kept', 'Kept'],
  ];
  const isKept = view === 'kept';

  return (
    <>
      <div className="review-sliders">
        {tab === 'blurry' ? (
          <>
            <Slider label="Photos with faces" hint="Face sharpness below this is blurry" min={0} max={1000} step={10} value={limits.face} onChange={set('face')} />
            <Slider label="Photos without faces" hint="Whole-photo sharpness below this is blurry" min={0} max={1000} step={10} value={limits.photo} onChange={set('photo')} />
          </>
        ) : (
          <Slider label="Eyes closed from" hint="0 = open, 1 = closed. Lower finds more photos, with more mistakes" min={0.05} max={0.95} step={0.05} value={limits.eyes} onChange={set('eyes')} />
        )}
      </div>

      <div className="review-bar">
        <div className="seg">
          {views.map(([key, label]) => (
            <button key={key} className={view === key ? 'on' : ''} aria-pressed={view === key} onClick={() => show(key)}>
              {label} <span className="count">{fmtNum(lists[key].length)}</span>
            </button>
          ))}
        </div>
        {shown.length > 0 && (
          <div className="head-actions">
            <button className="btn ghost" onClick={() => setPicked(new Set(ids.length === shown.length ? [] : shown.map((p) => p.id)))}>
              {ids.length === shown.length ? 'Select none' : 'Select all'}
            </button>
            <button className="btn" disabled={!ids.length || busy} onClick={() => keep(ids, !isKept)}>
              {isKept ? 'Undo keep' : 'Keep'}{ids.length ? ` (${fmtNum(ids.length)})` : ''}
            </button>
            {!isKept && (
              <button className="btn danger" disabled={!ids.length || busy || job.running} onClick={() => setConfirming(true)}
                title={job.running ? `Wait for "${job.title}" to finish` : 'Asks before moving'}>
                Move to backup{ids.length ? ` (${fmtNum(ids.length)})` : ''}
              </button>
            )}
          </div>
        )}
      </div>

      {view === 'unreadable' && list.length > 0 && (
        <p className="muted small">At least one face could not be measured, often because it is seen from the side. Check these yourself.</p>
      )}

      {!shown.length ? (
        <div className="empty-state">
          <div className="ok-dot"><Icon name="check" size={22} /></div>
          <b>{isKept ? 'No kept photos' : 'Nothing to review here'}</b>
          {!isKept && <span className="muted">Move the slider to look for more.</span>}
        </div>
      ) : (
        <div className="review-grid">
          {shown.map((p, i) => (
            <figure key={p.id} className={`review-card ${picked.has(p.id) ? 'picked' : ''}`}>
              <Thumb id={p.id} name={p.name} onClick={() => setOpen(i)} />
              <input type="checkbox" aria-label={`Select ${p.name}`} checked={picked.has(p.id)} onChange={() => toggle(p.id)} />
              <figcaption>
                <span className="muted small">{scoreText(p, tab)}</span>
                <button className="btn small-btn" disabled={busy} onClick={() => keep([p.id], !isKept)}>{isKept ? 'Undo' : 'Keep'}</button>
              </figcaption>
            </figure>
          ))}
        </div>
      )}
      {list.length > count && (
        <div className="pager"><button className="btn" onClick={() => setCount(count + PAGE)}>Show more ({fmtNum(list.length - count)} left)</button></div>
      )}

      {open !== null && shown[open] && (
        <Lightbox photos={shown} index={open} onIndex={setOpen} onClose={() => setOpen(null)} />
      )}

      {confirming && (
        <Modal width={460} onClose={busy ? undefined : () => setConfirming(false)}>
          <div className="modal-head"><h2>Move {plural(ids.length, 'photo')} to backup?</h2></div>
          <p>The original {ids.length === 1 ? 'file moves' : 'files move'} out of the client's folder into its <span className="mono">Backup\Blur</span> folder. Nothing is deleted, but the app no longer shows {ids.length === 1 ? 'it' : 'them'}.</p>
          <p className="muted small">Restore on the Backup tab moves {ids.length === 1 ? 'it' : 'them'} back to the event folder.</p>
          <div className="modal-actions">
            <button className="btn" autoFocus disabled={busy} onClick={() => setConfirming(false)}>Cancel</button>
            <button className="btn primary" disabled={busy || !ids.length} onClick={() => send('/api/review/move', { ids, confirm: true })}>
              {busy ? 'Moving…' : `Move ${plural(ids.length, 'photo')}`}
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}
