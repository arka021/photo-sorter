import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, fmtBytes, fmtDate, fmtNum, labelText, personName, previewUrl, useApi, workUrl } from '../api.js';
import FaceCrop from './FaceCrop.jsx';
import Icon from './Icon.jsx';
import Loader from './Loader.jsx';

// ---------- one thumbnail ----------

export function Thumb({ id, name, onClick, selected }) {
  return (
    <button className={`thumb ${selected === undefined ? '' : 'selectable'} ${selected ? 'selected' : ''}`} title={name} onClick={onClick}>
      <img loading="lazy" src={previewUrl(id)} alt={name || ''} onError={(e) => { e.currentTarget.style.visibility = 'hidden'; }} />
      {selected !== undefined && <span className="tick-box">{selected && <Icon name="check" size={14} />}</span>}
    </button>
  );
}

// ---------- grid of thumbnails; click opens the viewer ----------

export function PhotoGrid({ photos, onChanged }) {
  const [open, setOpen] = useState(null);
  const [selecting, setSelecting] = useState(false);
  const [picked, setPicked] = useState(() => new Set());
  if (!photos.length) return <div className="empty">No photos here.</div>;
  const toggle = (id) => setPicked((s) => {
    const next = new Set(s);
    if (next.has(id)) next.delete(id); else next.add(id);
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
          <Thumb key={p.id} id={p.id} name={p.name}
            selected={selecting ? picked.has(p.id) : undefined}
            onClick={() => (selecting ? toggle(p.id) : setOpen(i))} />
        ))}
      </div>
      {open !== null && <Lightbox photos={photos} index={open} onIndex={setOpen} onClose={() => setOpen(null)} onChanged={onChanged} />}
    </>
  );
}

// ---------- move the selected photos to another folder ----------

export function MoveBar({ ids, allIds, setPicked, onCancel, onMoved, children }) {
  const [labels, setLabels] = useState(null);
  const [names, setNames] = useState([]);
  const [busy, setBusy] = useState(false);
  const first = ids[0] ?? allIds[0];

  // folders of this client: the same list the viewer shows
  useEffect(() => {
    if (!first || labels) return;
    api(`/api/photos/${first}`).then((d) => { setLabels(d.labels); setNames(d.folderNames || []); }).catch(() => setLabels(['unsorted']));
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

  return (
    <div className="move-bar">
      <div className="move-bar-top">
        <strong>{ids.length ? `${fmtNum(ids.length)} selected` : 'Click photos to select them'}</strong>
        <button className="btn ghost" onClick={() => setPicked(new Set(ids.length === allIds.length ? [] : allIds))}>
          {ids.length === allIds.length ? 'Select none' : 'Select all'}
        </button>
        {children}
        <span className="grow" />
        <button className="btn ghost" onClick={onCancel}>Cancel</button>
      </div>
      <div className="move-bar-row">
        <span className="muted small">Move to:</span>
        <FolderChoices labels={labels || []} names={names} disabled={!ids.length || busy} onPick={moveTo} />
      </div>
    </div>
  );
}

// existing folders as chips, plus "New folder" that asks for a name ("folder" or "main/sub");
// names: every folder folder_rules.json knows, offered while typing
export function FolderChoices({ labels, names = [], current, disabled, onPick }) {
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
          <input autoFocus type="text" value={name} placeholder="e.g. travel/river" list="folder-names" onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => e.key === 'Escape' && (e.stopPropagation(), setNaming(false))} />
          <datalist id="folder-names">{names.filter((n) => !labels.includes(n)).map((n) => <option key={n} value={n} />)}</datalist>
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
  const move = (d) => onIndex((index + d + photos.length) % photos.length);

  useEffect(() => {
    let alive = true;
    setDetail(null);
    api(`/api/photos/${item.id}`).then((d) => alive && setDetail(d)).catch((e) => alive && setDetail({ error: e.message }));
    return () => { alive = false; };
  }, [item.id]);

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
      setDetail((d) => ({ ...d, event_label: r.label, event_id: r.event_id, folder_manual: true }));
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
        {/* the 1600 px work copy; the 512 px preview if there is none */}
        <img key={item.id} src={workUrl(item.id)} alt={item.name || ''}
          onError={(e) => { if (!e.currentTarget.src.endsWith('/preview')) e.currentTarget.src = previewUrl(item.id); }} />
      </div>
      <aside className="viewer-panel">
        {!detail && <div className="muted">Loading…</div>}
        {detail?.error && <div className="form-error">{detail.error}</div>}
        {detail && !detail.error && <>
          <div className="viewer-title">{detail.name}</div>
          <div className="muted">{camera}</div>
          {detail.width && <div className="muted small">{detail.width} × {detail.height} px
            {detail.companions?.length ? ` · RAW: ${detail.companions.map((c) => c.split(/[\\/]/).pop()).join(', ')}` : ''}</div>}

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
            names={detail.folderNames} current={detail.event_label} disabled={saving} onPick={setLabel} />
          <div className="muted small folder-why">
            {detail.folder_manual ? 'You put this photo here: sorting again leaves it here.'
              : detail.folder_auto ? `Sorted by what is in it: ${labelText(detail.folder_auto)}${detail.folder_confidence != null ? ` (${Math.round(detail.folder_confidence * 100)}% sure)` : ''}` : null}
          </div>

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
