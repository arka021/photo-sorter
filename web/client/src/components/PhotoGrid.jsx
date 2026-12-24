import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, fmtBytes, fmtDate, fmtNum, labelText, personName, previewUrl, useApi } from '../api.js';
import FaceCrop from './FaceCrop.jsx';
import Icon from './Icon.jsx';
import Loader from './Loader.jsx';
import { useJob } from '../jobs.jsx';

// ---------- one thumbnail ----------

export function Thumb({ id, name, onClick, selected, edited }) {
  return (
    <button className={`thumb ${selected === undefined ? '' : 'selectable'} ${selected ? 'selected' : ''}`} title={name} onClick={onClick}>
      <img loading="lazy" src={previewUrl(id)} alt={name || ''} onError={(e) => { e.currentTarget.style.visibility = 'hidden'; }} />
      {selected !== undefined && <span className="tick-box">{selected && <Icon name="check" size={14} />}</span>}
      {edited && <span className="edited-badge" title="Edited">Edited</span>}
    </button>
  );
}

// ---------- grid of thumbnails; click opens the viewer ----------

export function PhotoGrid({ photos, onChanged }) {
  const [open, setOpen] = useState(null);
  const [selecting, setSelecting] = useState(false);
  const [picked, setPicked] = useState(() => new Set());
  const [lastIndex, setLastIndex] = useState(null);
  if (!photos.length) return <div className="empty">No photos here.</div>;
  const toggle = (id, index, shift) => setPicked((s) => {
    const next = new Set(s);
    if (shift && lastIndex !== null) {
      const from = Math.min(lastIndex, index);
      const to = Math.max(lastIndex, index);
      for (let i = from; i <= to; i++) next.add(photos[i].id);
    } else if (next.has(id)) next.delete(id); else next.add(id);
    setLastIndex(index);
    return next;
  });
  const stop = () => { setSelecting(false); setPicked(new Set()); };
  return (
    <>
      {selecting ? (
        <MoveBar ids={[...picked]} allIds={photos.map((p) => p.id)} setPicked={setPicked} onCancel={stop}
          onMoved={() => { stop(); onChanged?.(); }} />
      ) : (
        <div className="grid-tools">
          <button className="btn" onClick={() => setSelecting(true)}><Icon name="check" size={15} /> Select photos to move</button>
        </div>
      )}
      <div className="photo-grid">
        {photos.map((p, i) => (
          <Thumb key={p.id} id={p.id} name={p.name} edited={p.has_edit}
            selected={selecting ? picked.has(p.id) : undefined}
            onClick={(e) => (selecting ? toggle(p.id, i, e.shiftKey) : setOpen(i))} />
        ))}
      </div>
      {open !== null && <Lightbox photos={photos} index={open} onIndex={setOpen} onClose={() => setOpen(null)} onChanged={onChanged} />}
    </>
  );
}

// ---------- move the selected photos to another folder ----------

function MoveBar({ ids, allIds, setPicked, onCancel, onMoved }) {
  const [labels, setLabels] = useState(null);
  const [busy, setBusy] = useState(false);
  const { openAutoEdit } = useJob();
  const first = ids[0] ?? allIds[0];

  // folders of this client: the same list the viewer shows
  useEffect(() => {
    if (!first || labels) return;
    api(`/api/photos/${first}`).then((d) => setLabels(d.labels)).catch(() => setLabels(['other']));
  }, [first, labels]);

  const moveTo = async (label) => {
    if (!ids.length || busy) return;
    setBusy(true);
    try {
      await api('/api/photos/move', { method: 'POST', body: { ids, label } });
      onMoved();
    } catch (e) {
      alert(e.message);
    } finally {
      setBusy(false);
    }
  };

  const editSelected = async () => {
    if (!ids.length || busy) return;
    if (ids.length > 50) {
      alert('Select up to 50 photos for Auto Edit.');
      return;
    }
    setBusy(true);
    try {
      await api('/api/edit-selected', { method: 'POST', body: { photoIds: ids } });
      openAutoEdit();
    } catch (e) {
      alert(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="move-bar">
      <div className="move-bar-top">
        <strong>{ids.length ? `${fmtNum(ids.length)} selected` : 'Click photos to select them'}</strong>
        <button className="btn ghost" onClick={() => setPicked(new Set(ids.length === allIds.length ? [] : allIds))}>
          {ids.length === allIds.length ? 'Select none' : 'Select all'}
        </button>
        <span className="grow" />
        <button className="btn ghost" onClick={onCancel}>Cancel</button>
      </div>
      <div className="move-bar-row">
        <span className="muted small">Move to:</span>
        <FolderChoices labels={labels || []} disabled={!ids.length || busy} onPick={moveTo} />
        <button className="btn primary" disabled={!ids.length || busy || ids.length > 50} onClick={editSelected}>Auto edit selected ({ids.length})</button>
      </div>
    </div>
  );
}

// existing folders as chips, plus "New folder" that asks for a name
export function FolderChoices({ labels, current, disabled, onPick }) {
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState('');
  const submit = (e) => {
    e.preventDefault();
    const v = name.trim();
    if (!v) return;
    setNaming(false);
    setName('');
    onPick(v.toLowerCase());
  };
  return (
    <div className="chips">
      {labels.map((l) => (
        <button key={l} className={`chip ${l === current ? 'on' : ''}`} disabled={disabled} onClick={() => onPick(l)}>{labelText(l)}</button>
      ))}
      {naming ? (
        <form className="new-folder" onSubmit={submit}>
          <input autoFocus type="text" value={name} placeholder="Folder name" onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => e.key === 'Escape' && (e.stopPropagation(), setNaming(false))} />
          <button className="chip on" disabled={disabled || !name.trim()}>Move</button>
        </form>
      ) : (
        <button className="chip dashed" disabled={disabled} onClick={() => setNaming(true)}>+ New folder</button>
      )}
    </div>
  );
}

// ---------- paged list of photos for any filter (client, event, person) ----------

export function PagedPhotos({ query }) {
  const [params, setParams] = useSearchParams();
  const [changed, setChanged] = useState(0);
  const page = Math.max(0, Number(params.get('page') || 0));
  const limit = 120;
  const qs = new URLSearchParams({ ...query, limit, offset: page * limit });
  const state = useApi(`/api/photos?${qs}`, changed);
  const go = (p) => {
    const next = new URLSearchParams(params);
    next.set('page', p);
    setParams(next);
    document.querySelector('.content')?.scrollTo(0, 0);
  };
  return (
    <Loader state={state}>
      {(data) => {
        const pages = Math.max(1, Math.ceil(data.total / limit));
        return (
          <>
            <PhotoGrid photos={data.photos} onChanged={() => setChanged((n) => n + 1)} />
            {pages > 1 && (
              <div className="pager">
                <button className="btn" disabled={page === 0} onClick={() => go(page - 1)}>Previous</button>
                <span className="muted">Page {page + 1} of {pages} · {fmtNum(data.total)} photos</span>
                <button className="btn" disabled={page >= pages - 1} onClick={() => go(page + 1)}>Next</button>
              </div>
            )}
          </>
        );
      }}
    </Loader>
  );
}

// ---------- viewer: photo large, details, one-click label fix ----------

export function Lightbox({ photos, index, onIndex, onClose, onChanged }) {
  const item = photos[index];
  const [detail, setDetail] = useState(null);
  const [saving, setSaving] = useState(false);
  const [editing, setEditing] = useState(false);
  const [autoEdit, setAutoEdit] = useState(null);
  const [editParams, setEditParams] = useState(null);
  const [editedUrl, setEditedUrl] = useState('');
  const [split, setSplit] = useState(50);
  const move = (d) => onIndex((index + d + photos.length) % photos.length);

  useEffect(() => {
    let alive = true;
    setDetail(null);
    setEditing(false);
    setAutoEdit(null);
    setEditParams(null);
    if (editedUrl) URL.revokeObjectURL(editedUrl);
    setEditedUrl('');
    api(`/api/photos/${item.id}`).then((d) => alive && setDetail(d)).catch((e) => alive && setDetail({ error: e.message }));
    return () => { alive = false; };
  }, [item.id]);

  useEffect(() => {
    if (!editing || !editParams) return;
    let alive = true;
    const timer = setTimeout(async () => {
      try {
        const response = await fetch(`/api/photos/${item.id}/edit-preview`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ photoIds: [item.id], params: editParams }),
        });
        if (!response.ok) throw new Error(await response.text());
        const blob = await response.blob();
        if (!alive) return;
        setEditedUrl((old) => { if (old) URL.revokeObjectURL(old); return URL.createObjectURL(blob); });
      } catch (e) { console.error(e); }
    }, 180);
    return () => { alive = false; clearTimeout(timer); };
  }, [editing, editParams, item.id]);

  const startAutoEdit = async () => {
    try {
      const data = await api(`/api/photos/${item.id}/auto-edit`, { method: 'POST', body: { photoIds: [item.id] } });
      setAutoEdit(data);
      setEditParams(data.params);
      setEditing(true);
    } catch (e) { alert(e.message); }
  };

  const changePreset = async (preset) => {
    try {
      const data = await api(`/api/photos/${item.id}/auto-edit`, { method: 'POST', body: { photoIds: [item.id], preset } });
      setAutoEdit(data);
      setEditParams(data.params);
    } catch (e) { alert(e.message); }
  };

  const saveEdit = async () => {
    if (!editParams) return;
    setSaving(true);
    try {
      const result = await api(`/api/photos/${item.id}/edit-save`, { method: 'POST', body: { photoIds: [item.id], params: editParams, xmp: true } });
      setDetail((d) => ({ ...d, edit_output_path: result.output_path }));
      onChanged?.();
    } catch (e) { alert(e.message); }
    finally { setSaving(false); }
  };

  const resetEdit = () => autoEdit && setEditParams({ ...autoEdit.params });
  const openEdited = () => api(`/api/photos/${item.id}/reveal`, { method: 'POST', body: { where: 'edited' } }).catch((e) => alert(e.message));

  useEffect(() => {
    const onKey = (e) => {
      if (e.target.tagName === 'INPUT') return;
      if (e.key === 'Escape') onClose();
      if (e.key === 'ArrowLeft' && photos.length > 1) move(-1);
      if (e.key === 'ArrowRight' && photos.length > 1) move(1);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  });

  const setLabel = async (label) => {
    if (label === detail.event_label || saving) return;
    setSaving(true);
    try {
      const r = await api(`/api/photos/${item.id}`, { method: 'PATCH', body: { label } });
      setDetail((d) => ({ ...d, event_label: r.label, event_id: r.event_id }));
      onChanged?.();
    } catch (e) {
      alert(e.message);
    } finally {
      setSaving(false);
    }
  };

  const reveal = () => api(`/api/photos/${item.id}/reveal`, { method: 'POST' }).catch((e) => alert(e.message));
  const revealSorted = () => api(`/api/photos/${item.id}/reveal`, { method: 'POST', body: { where: 'sorted' } }).catch((e) => alert(e.message));

  const people = detail?.faces
    ? [...new Map(detail.faces.filter((f) => f.person_cluster).map((f) => [f.person_cluster, f])).values()]
    : [];
  const camera = detail && [[detail.camera_make, detail.camera_model].filter(Boolean).join(' ').replace(/^(\w+) CORPORATION /i, '$1 '), fmtBytes(detail.file_size)]
    .filter(Boolean).join(', ');

  return (
    <div className="viewer" role="dialog" aria-modal="true" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <button className="viewer-close" aria-label="Close" onClick={onClose}><Icon name="close" size={22} /></button>
      {photos.length > 1 && <button className="viewer-nav prev" aria-label="Previous" onClick={() => move(-1)}><Icon name="left" size={26} /></button>}
      <div className="viewer-stage" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
        {editing && editedUrl ? (
          <div className="before-after">
            <img src={previewUrl(item.id)} alt={item.name || ''} />
            <div className="before-after-edited" style={{ width: `${split}%` }}>
              <img src={editedUrl} alt="Edited preview" />
            </div>
            <input className="before-after-slider" type="range" min="0" max="100" value={split} onChange={(e) => setSplit(Number(e.target.value))} aria-label="Before and after" />
          </div>
        ) : <img src={previewUrl(item.id)} alt={item.name || ''} />}
      </div>
      <aside className="viewer-panel">
        {!detail && <div className="muted">Loading…</div>}
        {detail?.error && <div className="form-error">{detail.error}</div>}
        {detail && !detail.error && <>
          <div className="viewer-title">{detail.name}</div>
          <div className="muted">{camera}</div>
          <button className="btn wide" onClick={startAutoEdit}>Auto edit</button>
          {editing && editParams && (
            <div className="auto-editor">
              <div className="viewer-label">Preset</div>
              <select value={autoEdit?.preset || 'other'} onChange={(e) => changePreset(e.target.value)}>
                {['other', 'mehendi', 'haldi', 'wedding', 'biday', 'reception'].map((p) => <option key={p} value={p}>{p}</option>)}
              </select>
              {[
                ['exposure', -1.5, 1.5, 0.1], ['temperature', -50, 50, 1], ['tint', -30, 30, 1],
                ['contrast', -30, 30, 1], ['highlights', -50, 50, 1], ['shadows', -50, 50, 1],
                ['whites', -30, 30, 1], ['blacks', -30, 30, 1], ['vibrance', -30, 30, 1],
                ['saturation', -30, 30, 1], ['skin_warmth', -20, 20, 1], ['straighten_angle', -2.5, 2.5, 0.1],
              ].map(([key, min, max, step]) => (
                <label className="auto-slider" key={key}>
                  <span>{key.replace('_', ' ')}</span>
                  <input type="range" min={min} max={max} step={step} value={editParams[key] || 0}
                    onChange={(e) => setEditParams((p) => ({ ...p, [key]: Number(e.target.value) }))} />
                  <b>{Number(editParams[key] || 0).toFixed(step < 1 ? 1 : 0)}</b>
                </label>
              ))}
              <div className="auto-actions">
                <button className="btn" onClick={resetEdit}>Reset</button>
                <button className="btn primary" disabled={saving} onClick={saveEdit}>Save edit</button>
              </div>
              {detail.edit_output_path && <button className="btn wide" onClick={openEdited}>Open edited file</button>}
            </div>
          )}

          <div className="viewer-label">Taken</div>
          <div>{fmtDate(detail.taken_at)}</div>

          <div className="viewer-label">People in this photo</div>
          {people.length ? (
            <div className="avatars">
              {people.map((f) => (
                <Link key={f.person_cluster} to={`/person/${f.person_cluster}`} onClick={onClose} title={personName(f)}>
                  <FaceCrop photoId={detail.id} bbox={f.bbox} size={38} title={personName(f)} />
                </Link>
              ))}
            </div>
          ) : <div className="muted">Nobody found</div>}

          <div className="viewer-label">Folder <span className="small">· click another one to move this photo there</span></div>
          <FolderChoices labels={detail.labels.includes(detail.event_label) || !detail.event_label ? detail.labels : [...detail.labels, detail.event_label]}
            current={detail.event_label} disabled={saving} onPick={setLabel} />

          <div className="viewer-foot">
            <div className="muted small">{index + 1} of {photos.length}</div>
            <button className="btn wide" onClick={reveal}>Open original in {navigator.platform.startsWith('Win') ? 'Windows' : 'folder'}</button>
            <button className="btn wide" onClick={revealSorted}><Icon name="folder" size={16} /> Open in sorted folder</button>
          </div>
        </>}
      </aside>
      {photos.length > 1 && <button className="viewer-nav next" aria-label="Next" onClick={() => move(1)}><Icon name="chevron" size={26} /></button>}
    </div>
  );
}
