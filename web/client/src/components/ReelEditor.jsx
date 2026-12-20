import { useEffect, useMemo, useRef, useState } from 'react';
import { api, fmtNum, previewUrl } from '../api.js';
import Icon from './Icon.jsx';
import Modal from './Modal.jsx';

// ---------- the photos of a reel, before the video is made ----------
// slots = [{ duration, item: { photo: id } | { upload: name } | { frame: 'demo id/NN.jpg' } }]: one
// photo per slot, in order. A frame is a picture taken from an uploaded demo reel.
// The live preview plays the reel in the browser straight away (same timing, zoom and fades as
// the finished video, with the song), so every change can be checked before "Make video".

export const itemUrl = (item) => (!item ? null : item.upload ? `/api/reel-images/${item.upload}`
  : item.frame ? `/api/template-files/${item.frame.replace('/', '/frames/')}` : previewUrl(item.photo));

// the demo reels and their pictures, loaded once per page
let demosCache = null;
const loadDemos = () => (demosCache ||= api('/api/templates').then((d) => d.templates).catch((e) => { demosCache = null; throw e; }));
const framesCache = new Map();
const loadFrames = (id) => {
  if (!framesCache.has(id)) framesCache.set(id, api(`/api/templates/${id}/frames`).then((d) => d.frames).catch((e) => { framesCache.delete(id); throw e; }));
  return framesCache.get(id);
};
const fmtSec = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const ZOOM = 0.10;

export function ReelEditor({ draft, setDraft, song, client, pick, styleId, templates = [] }) {
  const [current, setCurrent] = useState(0);
  // the place a picture of the boxes below goes into: the first empty one to start with
  const [target, setTarget] = useState(() => Math.max(0, draft.slots.findIndex((s) => !s.item)));
  const [filling, setFilling] = useState(false); // choose a demo whose pictures go in every place
  const [seek, setSeek] = useState(null); // { time, n }: ask the preview to jump
  const [replacing, setReplacing] = useState(null); // slot index
  const starts = useMemo(() => {
    let t = 0;
    return draft.slots.map((s) => { const st = t; t += s.duration; return st; });
  }, [draft.slots]);

  const setItem = (i, item) => setDraft((d) => ({ ...d, slots: d.slots.map((s, k) => (k === i ? { ...s, item } : s)) }));
  // move a photo to the next/previous slot: the slots keep their timing, the photos swap
  const move = (i, dir) => setDraft((d) => {
    const j = i + dir;
    if (j < 0 || j >= d.slots.length) return d;
    const slots = d.slots.map((s) => ({ ...s }));
    [slots[i].item, slots[j].item] = [slots[j].item, slots[i].item];
    return { ...d, slots };
  });
  const jump = (i) => setSeek({ time: starts[i] + 0.01, n: Date.now() });
  // a picture of a demo box: into the chosen place, then on to the next empty place (or the next one)
  const putFrame = (frame) => {
    const i = target;
    setItem(i, { frame });
    jump(i);
    const slots = draft.slots;
    let next = -1;
    for (let k = 1; k <= slots.length && next < 0; k++) {
      const j = (i + k) % slots.length;
      if (!slots[j].item && j !== i) next = j;
    }
    setTarget(next >= 0 ? next : Math.min(i + 1, slots.length - 1));
  };
  const filled = draft.slots.filter((s) => s.item).length;

  return (
    <div className="reel-editor">
      <LivePreview slots={draft.slots} starts={starts} fade={draft.fade} song={song} seek={seek} onSlot={setCurrent} />
      <div className="reel-editor-side">
        <div className="muted small">
          {draft.slots.length} places · {fmtSec(draft.seconds)} {draft.mode === 'demo' ? '· cut like the demo' : '· soft fades'}
          {filled < draft.slots.length ? <> · <b>{draft.slots.length - filled} still empty</b></> : ''}.
          Click a place to choose it (blue), then click a picture in the boxes below. <b>Change</b> opens all pictures, ‹ › moves one.
        </div>
        <div className="editor-tools">
          <button className="btn small-btn" onClick={() => setFilling(true)} title="Put the pictures of another demo reel in every place">
            <Icon name="film" size={14} /> Use pictures from a demo reel
          </button>
        </div>
        <div className="slots">
          {draft.slots.map((s, i) => (
            <div key={i} className={`slot ${i === current ? 'on' : ''} ${i === target ? 'target' : ''}`}>
              <button className={`slot-img ${s.item ? '' : 'empty'}`} style={s.item ? { backgroundImage: `url(${itemUrl(s.item)})` } : undefined}
                onClick={() => { setTarget(i); jump(i); }} title="Choose this place">
                <span className="slot-n">{i + 1}</span>
                {!s.item && <span className="slot-empty">empty</span>}
                {s.item?.upload && <span className="slot-new">new</span>}
                {s.item?.frame && <span className="slot-new demo">demo</span>}
              </button>
              <div className="slot-bar">
                <button className="icon-btn" disabled={i === 0} onClick={() => move(i, -1)} title="Move earlier"><Icon name="left" size={14} /></button>
                <span className="muted small">{s.duration.toFixed(1)}s</span>
                <button className="icon-btn" disabled={i === draft.slots.length - 1} onClick={() => move(i, 1)} title="Move later"><Icon name="chevron" size={14} /></button>
              </div>
              <button className="btn small-btn slot-change" onClick={() => setReplacing(i)}>{s.item ? 'Change' : 'Choose'}</button>
            </div>
          ))}
        </div>
      </div>
      <DemoBoxes templates={templates} styleId={styleId} target={target} slots={draft.slots} onPick={putFrame} />
      {filling && (
        <DemoFill styleId={styleId} onClose={() => setFilling(false)}
          onFill={(frames) => {
            setDraft((d) => ({ ...d, slots: d.slots.map((s, k) => ({ ...s, item: { frame: frames[k % frames.length].frame } })) }));
            setFilling(false);
            setSeek({ time: 0, n: Date.now() });
          }} />
      )}
      {replacing !== null && (
        <PhotoPicker client={client} pick={pick} styleId={styleId} current={draft.slots[replacing].item || {}}
          title={`Photo ${replacing + 1} of ${draft.slots.length}`}
          onClose={() => setReplacing(null)}
          onPick={(item) => { setItem(replacing, item); jump(replacing); setReplacing(null); }} />
      )}
    </div>
  );
}

// ---------- live preview in the browser ----------

function LivePreview({ slots, starts, fade, song, seek, onSlot }) {
  const total = slots.reduce((a, s) => a + s.duration, 0);
  const [t, setT] = useState(0);
  const [playing, setPlaying] = useState(false);
  const clock = useRef({ at: 0, t: 0 });
  const audio = useRef(null);
  const tRef = useRef(0);
  tRef.current = t;
  const songStart = Number(song?.start) || 0;

  // the song, played next to the pictures
  useEffect(() => {
    const a = song?.preview ? new Audio(song.preview) : null;
    if (a) a.loop = true;
    audio.current = a;
    if (a && playing) { syncAudio(tRef.current, true); a.play().catch(() => {}); }
    return () => a?.pause();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [song?.preview, songStart]);

  function syncAudio(time, force = false) {
    const a = audio.current;
    if (!a) return;
    let want = songStart + time;
    if (a.duration && want >= a.duration) want %= a.duration;
    if (force || Math.abs(a.currentTime - want) > 0.3) {
      try { a.currentTime = want; } catch { /* not loaded yet */ }
    }
  }

  // the clock
  useEffect(() => {
    if (!playing) return undefined;
    let id;
    const tick = () => {
      let now = clock.current.t + (performance.now() - clock.current.at) / 1000;
      if (now >= total) { // loop
        now = 0;
        clock.current = { at: performance.now(), t: 0 };
        syncAudio(0, true);
      }
      setT(now);
      syncAudio(now);
      id = requestAnimationFrame(tick);
    };
    id = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, total]);

  const play = () => {
    clock.current = { at: performance.now(), t: tRef.current >= total ? 0 : tRef.current };
    setPlaying(true);
    syncAudio(clock.current.t, true);
    audio.current?.play().catch(() => {});
  };
  const pause = () => { setPlaying(false); audio.current?.pause(); };
  const goTo = (time) => {
    const v = Math.max(0, Math.min(total - 0.01, time));
    clock.current = { at: performance.now(), t: v };
    setT(v);
    syncAudio(v, true);
  };

  useEffect(() => { if (seek) goTo(seek.time); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [seek?.n]);
  useEffect(() => () => audio.current?.pause(), []);

  let idx = 0;
  for (let i = 0; i < starts.length; i++) if (starts[i] <= t) idx = i;
  useEffect(() => { onSlot?.(idx); }, [idx, onSlot]);

  const layer = (i) => {
    const s = slots[i];
    if (!s) return null;
    const local = t - starts[i];
    const dur = s.duration + (i < slots.length - 1 ? fade : 0);
    const p = Math.max(0, Math.min(1, local / dur));
    const scale = i % 2 === 0 ? 1 + ZOOM * p : 1 + ZOOM - ZOOM * p;
    let opacity = 0;
    if (i === idx) opacity = i > 0 && fade > 0 && local < fade ? local / fade : 1;
    if (i === idx - 1 && fade > 0 && t - starts[idx] < fade) opacity = 1;
    const url = itemUrl(s.item);
    if (!url) {
      return <div key={`${i}-empty`} className="lp-layer lp-empty" style={{ opacity, zIndex: i }}>Place {i + 1}: no picture yet</div>;
    }
    return (
      <div key={`${i}-${url}`} className="lp-layer" style={{ opacity, zIndex: i }}>
        <div className="lp-bg" style={{ backgroundImage: `url(${url})` }} />
        <img src={url} alt="" style={{ transform: `scale(${scale})` }} />
      </div>
    );
  };

  return (
    <div className="live-preview">
      <div className="lp-screen" onClick={() => (playing ? pause() : play())}>
        {layer(idx - 1)}
        {layer(idx)}
        {/* the next photo, hidden, so it is loaded before it is needed */}
        {slots[idx + 1]?.item && <img className="lp-preload" src={itemUrl(slots[idx + 1].item)} alt="" />}
        {!playing && <span className="lp-play"><Icon name="play" size={30} /></span>}
        <span className="lp-count">{idx + 1}/{slots.length}</span>
      </div>
      <div className="lp-controls">
        <button className="icon-btn" onClick={() => (playing ? pause() : play())} title={playing ? 'Pause' : 'Play'}>
          <Icon name={playing ? 'stop' : 'play'} size={16} />
        </button>
        <div className="lp-track" onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          goTo(((e.clientX - r.left) / r.width) * total);
        }}>
          {starts.slice(1).map((st, i) => <span key={i} className="lp-cut" style={{ left: `${(st / total) * 100}%` }} />)}
          <div className="lp-fill" style={{ width: `${(t / total) * 100}%` }} />
        </div>
        <span className="muted small lp-time">{fmtSec(t)} / {fmtSec(total)}</span>
      </div>
      <div className="muted small lp-note">{song?.preview ? `♫ ${song.title}` : 'No song chosen'} · live preview, the video is made with full-size photos</div>
    </div>
  );
}

// ---------- choose another photo for one slot ----------

function PhotoPicker({ client, pick, styleId, current, title, onPick, onClose }) {
  const [scope, setScope] = useState(client ? 'folder' : 'demo');
  const [list, setList] = useState({ photos: [], total: 0, loading: true });
  const [uploading, setUploading] = useState(false);
  const input = useRef(null);

  const filter = scope === 'folder' && pick ? (pick.person !== undefined ? { person: pick.person } : { label: pick.label }) : {};
  const load = (offset = 0) => {
    setList((l) => ({ ...l, loading: true }));
    api(`/api/photos?${new URLSearchParams({ client, limit: 120, offset, ...filter })}`)
      .then((d) => setList((l) => ({ photos: offset ? [...l.photos, ...d.photos] : d.photos, total: d.total, loading: false })))
      .catch((e) => { alert(e.message); setList((l) => ({ ...l, loading: false })); });
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { if (scope !== 'demo' && client) load(0); }, [scope]);

  const upload = async (file) => {
    if (!file) return;
    if (!file.type.startsWith('image/')) { alert('Choose a photo (JPG or PNG)'); return; }
    setUploading(true);
    try {
      const res = await fetch('/api/reel-images/upload', { method: 'POST', headers: { 'Content-Type': file.type }, body: file });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || res.statusText);
      onPick({ upload: data.upload });
    } catch (e) {
      alert(e.message);
    } finally {
      setUploading(false);
    }
  };

  return (
    <Modal onClose={onClose} width={860}>
      <div className="modal-head">
        <div>
          <h2>Change {title.toLowerCase()}</h2>
          <p className="muted">Click a photo to put it in this place, or upload a new one.</p>
        </div>
        <button className="icon-btn" onClick={onClose} aria-label="Close"><Icon name="close" /></button>
      </div>
      <div className="picker-tools">
        <div className="seg">
          {client && <button className={scope === 'folder' ? 'on' : ''} onClick={() => setScope('folder')}>This folder</button>}
          {client && <button className={scope === 'all' ? 'on' : ''} onClick={() => setScope('all')}>All photos of the client</button>}
          <button className={scope === 'demo' ? 'on' : ''} onClick={() => setScope('demo')}>From demo reels</button>
        </div>
        <span className="grow" />
        <input ref={input} type="file" accept="image/*" hidden onChange={(e) => { upload(e.target.files[0]); e.target.value = ''; }} />
        <button className="btn primary" disabled={uploading} onClick={() => input.current.click()}>
          <Icon name="plus" size={16} /> {uploading ? 'Uploading…' : 'Upload a new photo'}
        </button>
      </div>
      {scope === 'demo' ? <DemoFrames styleId={styleId} current={current} onPick={onPick} /> : (<>
      <div className="picker-grid">
        {list.photos.map((p) => (
          <button key={p.id} className={`picker-photo ${current?.photo === p.id ? 'on' : ''}`} onClick={() => onPick({ photo: p.id })} title={p.name}>
            <img loading="lazy" src={previewUrl(p.id)} alt={p.name} />
          </button>
        ))}
      </div>
      <div className="picker-foot">
        <span className="muted small">{list.loading ? 'Loading…' : `${fmtNum(list.photos.length)} of ${fmtNum(list.total)} photos`}</span>
        {!list.loading && list.photos.length < list.total && <button className="btn" onClick={() => load(list.photos.length)}>Show more</button>}
      </div>
      </>)}
    </Modal>
  );
}

// ---------- pictures from the uploaded demo reels ----------

// the list of demos to choose from (the one whose style is used comes last)
function DemoChooser({ styleId, chosen, onChoose }) {
  const [demos, setDemos] = useState(null);
  useEffect(() => {
    loadDemos().then((list) => {
      const sorted = [...list.filter((t) => t.id !== styleId), ...list.filter((t) => t.id === styleId)];
      setDemos(sorted);
      if (!chosen && sorted[0]) onChoose(sorted[0]);
    }).catch((e) => { alert(e.message); setDemos([]); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  if (!demos) return <div className="muted small">Loading the demo reels…</div>;
  if (!demos.length) return <div className="muted small">No demo reels yet: upload one under “Demo reels” first.</div>;
  return (
    <>
    <div className="muted small demo-note">Use pictures only from your own reels: pictures from someone else's reel (with their name or watermark) belong to them.</div>
    <div className="demo-chooser">
      {demos.map((t) => (
        <button key={t.id} className={`demo-chip ${chosen?.id === t.id ? 'on' : ''}`} onClick={() => onChoose(t)} title={t.name}>
          <img src={t.thumbUrl} alt="" />
          <span>{t.name}{t.id === styleId ? ' (this style)' : ''}</span>
        </button>
      ))}
    </div>
    </>
  );
}

function useFrames(demo) {
  const [state, setState] = useState({ frames: [], loading: false });
  useEffect(() => {
    if (!demo) return undefined;
    let alive = true;
    setState({ frames: [], loading: true });
    loadFrames(demo.id)
      .then((frames) => alive && setState({ frames, loading: false }))
      .catch((e) => { if (alive) { alert(e.message); setState({ frames: [], loading: false }); } });
    return () => { alive = false; };
  }, [demo?.id]);
  return state;
}

// one place: click a picture of a demo
function DemoFrames({ styleId, current, onPick }) {
  const [demo, setDemo] = useState(null);
  const { frames, loading } = useFrames(demo);
  return (
    <>
      <DemoChooser styleId={styleId} chosen={demo} onChoose={setDemo} />
      <div className="picker-grid tall">
        {frames.map((f) => (
          <button key={f.frame} className={`picker-photo ${current?.frame === f.frame ? 'on' : ''}`} onClick={() => onPick({ frame: f.frame })}>
            <img loading="lazy" src={f.url} alt="" />
          </button>
        ))}
      </div>
      <div className="picker-foot">
        <span className="muted small">{loading ? 'Taking the pictures out of the demo (the first time takes a few seconds)…' : demo ? `${frames.length} pictures, one per shot of “${demo.name}”` : ''}</span>
      </div>
    </>
  );
}

// every place: the pictures of one demo, in its order
function DemoFill({ styleId, onFill, onClose }) {
  const [demo, setDemo] = useState(null);
  const { frames, loading } = useFrames(demo);
  return (
    <Modal onClose={onClose} width={860}>
      <div className="modal-head">
        <div>
          <h2>Use pictures from a demo reel</h2>
          <p className="muted">Every photo of this reel is replaced by the pictures of the chosen demo, in the same order. The song and the cuts stay as they are. You can still change single photos afterwards.</p>
        </div>
        <button className="icon-btn" onClick={onClose} aria-label="Close"><Icon name="close" /></button>
      </div>
      <DemoChooser styleId={styleId} chosen={demo} onChoose={setDemo} />
      <div className="picker-grid tall">
        {frames.map((f, i) => (
          <div key={f.frame} className="picker-photo static"><img loading="lazy" src={f.url} alt="" /><span className="slot-n">{i + 1}</span></div>
        ))}
      </div>
      <div className="picker-foot">
        <span className="muted small">{loading ? 'Taking the pictures out of the demo (the first time takes a few seconds)…' : demo ? `${frames.length} pictures` : ''}</span>
        <button className="btn primary" disabled={loading || !frames.length} onClick={() => onFill(frames)}>
          <Icon name="check" size={16} /> Use these pictures
        </button>
      </div>
    </Modal>
  );
}

// ---------- every demo reel in its own box: click a picture to put it in the chosen place ----------

function DemoBoxes({ templates, styleId, target, slots, onPick }) {
  const [open, setOpen] = useState(() => new Set(templates.map((t) => t.id)));
  const used = new Set(slots.map((s) => s.item?.frame).filter(Boolean));
  if (!templates.length) {
    return <div className="muted small demo-boxes-empty">Upload demo reels under “Demo reels” to use their pictures here.</div>;
  }
  const toggle = (id) => setOpen((cur) => { const n = new Set(cur); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  return (
    <div className="demo-boxes">
      <div className="demo-boxes-head">
        <b>Pictures of your demo reels</b>
        <span className="muted small">Click a picture: it goes into place <b>{target + 1}</b>. Pictures already used have a tick. Only use pictures from your own reels.</span>
      </div>
      {templates.map((t) => (
        <DemoBox key={t.id} t={t} isStyle={t.id === styleId} open={open.has(t.id)} onToggle={() => toggle(t.id)} used={used} onPick={onPick} />
      ))}
    </div>
  );
}

function DemoBox({ t, isStyle, open, onToggle, used, onPick }) {
  const [frames, setFrames] = useState(null);
  useEffect(() => {
    if (!open || frames) return;
    loadFrames(t.id).then(setFrames).catch((e) => { alert(e.message); setFrames([]); });
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const n = frames ? frames.filter((f) => used.has(f.frame)).length : 0;
  return (
    <div className="demo-box">
      <button className="demo-box-head" onClick={onToggle}>
        <img src={t.thumbUrl} alt="" />
        <span className="demo-box-name">{t.name}{isStyle ? ' (the sequence)' : ''}</span>
        <span className="muted small">{t.shots.length} pictures{n ? ` · ${n} used` : ''}</span>
        <Icon name={open ? 'close' : 'chevron'} size={14} />
      </button>
      {open && (
        <div className="demo-box-frames">
          {!frames && <span className="muted small">Taking the pictures out of the demo (the first time takes a few seconds)…</span>}
          {frames?.map((f, i) => (
            <button key={f.frame} className={`demo-frame ${used.has(f.frame) ? 'used' : ''}`} onClick={() => onPick(f.frame)} title={`Picture ${i + 1}`}>
              <img loading="lazy" src={f.url} alt="" />
              {used.has(f.frame) && <span className="demo-frame-tick"><Icon name="check" size={12} /></span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
