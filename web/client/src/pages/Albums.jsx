import { useEffect, useState } from 'react';
import { api, fmtNum, plural, previewUrl, useApi } from '../api.js';
import Icon from '../components/Icon.jsx';
import Loader from '../components/Loader.jsx';
import Modal from '../components/Modal.jsx';
import { Lightbox, Thumb } from '../components/PhotoGrid.jsx';
import { useJob } from '../jobs.jsx';
import { bestPhotos } from './Similar.jsx';

// The Best Photos group of a client, and the albums made from it.
// Everything is saved in the database; the original files are only copied by the export.

const STATUS = {
  new: ['grey', 'Not exported'],
  changed: ['amber', 'Changed since export'],
  exported: ['green', 'Exported'],
};

export function AlbumsTab({ client, refresh, onCollect, collecting, onChanged }) {
  const { finished } = useJob();
  const [changed, setChanged] = useState(0);
  const reload = () => { setChanged((n) => n + 1); onChanged(); }; // onChanged: the count on the tab
  const group = useApi(`/api/clients/${client.id}/best-group`, `${refresh}-${changed}`);
  const albums = useApi(`/api/clients/${client.id}/albums`, `${finished}-${changed}`);
  const [draft, setDraft] = useState(null); // the album being edited: { id, name, photos, cover }

  const edit = async (id) => {
    try {
      const a = await api(`/api/albums/${id}`);
      setDraft({ id: a.id, name: a.name, photos: a.photos, cover: a.cover_photo_id });
    } catch (e) {
      alert(e.message);
    }
  };

  if (draft) {
    return <AlbumEditor key={draft.id ?? 'new'} client={client} start={draft} onSaved={reload} onClose={() => { setDraft(null); reload(); }} />;
  }
  return (
    <>
      <Loader state={group}>
        {(g) => (
          <BestGroup client={client} group={g} collecting={collecting} onCollect={onCollect} onChanged={reload}
            onCreate={() => setDraft({ id: null, name: '', photos: g.photos, cover: null })} />
        )}
      </Loader>
      <h2 className="album-heading">Albums</h2>
      <Loader state={albums}>
        {(list) => (!list.length ? <p className="muted">No albums yet. Collect the best photos, then click “Create album”.</p> : (
          <div className="album-list">
            {list.map((a) => (
              <button key={a.id} className="album-card" onClick={() => edit(a.id)}>
                <span className="album-cover" style={a.cover ? { backgroundImage: `url(${previewUrl(a.cover)})` } : undefined} />
                <b>{a.name}</b>
                <span className="album-card-foot">
                  <span className="muted small">{plural(a.photo_count, 'photo')}</span>
                  <span className={`badge ${STATUS[a.status][0]}`}>{STATUS[a.status][1]}</span>
                </span>
              </button>
            ))}
          </div>
        ))}
      </Loader>
    </>
  );
}

// ---------- the Best Photos group ----------

function BestGroup({ client, group, collecting, onCollect, onChanged, onCreate }) {
  const [picking, setPicking] = useState(false);
  const [open, setOpen] = useState(null);
  const [busy, setBusy] = useState(false);
  const { photos, removed } = group;

  const change = async (ids, add) => {
    setBusy(true);
    try {
      await api(`/api/clients/${client.id}/best-group/photos`, { method: 'POST', body: { ids, add } });
      setPicking(false);
    } catch (e) {
      alert(e.message);
    } finally {
      setBusy(false);
      onChanged();
    }
  };

  if (!group.exists) {
    return (
      <div className="empty-state">
        <b>No Best Photos group yet</b>
        <span className="muted">It collects the best photo of each similar group, plus sharp single photos with open eyes.</span>
        <button className="btn primary" disabled={collecting} onClick={onCollect}>Create Best Photos group</button>
      </div>
    );
  }
  return (
    <section>
      <div className="review-bar">
        <h2 className="album-heading">Best Photos <span className="count">{fmtNum(photos.length)}</span></h2>
        <div className="head-actions">
          <button className="btn" disabled={collecting || busy} title="Your own additions and removals are kept" onClick={onCollect}>Collect again</button>
          <button className="btn" disabled={busy} onClick={() => setPicking(true)}><Icon name="plus" size={16} /> Add photos</button>
          <button className="btn primary" disabled={!photos.length} onClick={onCreate}>Create album</button>
        </div>
      </div>
      {!photos.length && <p className="muted">This group is empty. Add photos by hand, or collect again.</p>}
      <div className="review-grid">
        {photos.map((p, i) => (
          <figure key={p.id} className="review-card">
            <Thumb id={p.id} name={p.name} onClick={() => setOpen(i)} />
            <figcaption>
              <span className="muted small">{p.state === 'added' ? 'Added by you' : 'Collected'}</span>
              <button className="btn small-btn" disabled={busy} onClick={() => change([p.id], false)}>Remove</button>
            </figcaption>
          </figure>
        ))}
      </div>
      {removed.length > 0 && (
        <details className="album-removed">
          <summary>{plural(removed.length, 'photo')} removed by you</summary>
          <div className="review-grid">
            {removed.map((p) => (
              <figure key={p.id} className="review-card">
                <Thumb id={p.id} name={p.name} />
                <figcaption><span /><button className="btn small-btn" disabled={busy} onClick={() => change([p.id], true)}>Add back</button></figcaption>
              </figure>
            ))}
          </div>
        </details>
      )}
      {picking && (
        <PhotoPicker clientId={client.id} have={photos.map((p) => p.id)} busy={busy} onClose={() => setPicking(false)}
          onAdd={(list) => change(list.map((p) => p.id), true)} />
      )}
      {open !== null && photos[open] && <Lightbox photos={photos} index={open} onIndex={setOpen} onClose={() => setOpen(null)} />}
    </section>
  );
}

// ---------- pick photos of the client that are not in the list yet ----------

function PhotoPicker({ clientId, have, busy, onAdd, onClose }) {
  const LIMIT = 120;
  const [photos, setPhotos] = useState([]);
  const [total, setTotal] = useState(null);
  const [offset, setOffset] = useState(0);
  const [error, setError] = useState(null);
  const [picked, setPicked] = useState(() => new Map());

  useEffect(() => {
    let alive = true;
    api(`/api/photos?client=${clientId}&limit=${LIMIT}&offset=${offset}`)
      .then((d) => { if (alive) { setPhotos((old) => (offset ? [...old, ...d.photos] : d.photos)); setTotal(d.total); } })
      .catch((e) => alive && setError(e.message));
    return () => { alive = false; };
  }, [clientId, offset]);

  const toggle = (p) => setPicked((old) => {
    const next = new Map(old);
    if (next.has(p.id)) next.delete(p.id); else next.set(p.id, p);
    return next;
  });
  const left = photos.filter((p) => !have.includes(p.id));
  const [finding, setFinding] = useState(false);
  // tick the best photo of every similar group and every photo with nothing similar
  const selectBest = async () => {
    setFinding(true);
    try {
      const best = bestPhotos(await api(`/api/similar?client=${clientId}`)).filter((p) => !have.includes(p.id));
      if (!best.length) alert('All best photos are already in the list.');
      setPicked((old) => new Map([...old, ...best.map((p) => [p.id, p])]));
    } catch (e) {
      alert(e.message);
    } finally {
      setFinding(false);
    }
  };

  return (
    <Modal width={860} onClose={onClose}>
      <div className="modal-head">
        <div><h2>Add photos</h2><p className="muted">Every photo of this client that is not in the list yet.</p></div>
        <button className="icon-btn" aria-label="Close" onClick={onClose}><Icon name="close" /></button>
      </div>
      {error && <div className="form-error">{error}</div>}
      <div className="album-picker">
        <div className="photo-grid">
          {left.map((p) => <Thumb key={p.id} id={p.id} name={p.name} selected={picked.has(p.id)} onClick={() => toggle(p)} />)}
        </div>
        {total === null && !error && <div className="empty">Loading…</div>}
        {total !== null && !left.length && photos.length >= total && <div className="empty">All photos are already in the list.</div>}
        {total !== null && photos.length < total && (
          <div className="pager"><button className="btn" onClick={() => setOffset(photos.length)}>Show more</button></div>
        )}
      </div>
      <div className="modal-actions">
        <button className="btn" disabled={finding} onClick={selectBest}><Icon name="check" size={16} /> Select all best photos</button>
        {picked.size > 0 && <button className="btn ghost" onClick={() => setPicked(new Map())}>Clear</button>}
        <span className="grow" />
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn primary" disabled={!picked.size || busy} onClick={() => onAdd([...picked.values()])}>
          Add{picked.size ? ` ${plural(picked.size, 'photo')}` : ''}
        </button>
      </div>
    </Modal>
  );
}

// ---------- one album: name, order, cover, preview, export ----------

const same = (a, b) => a.name === b.name && a.cover === b.cover && a.photos.map((p) => p.id).join() === b.photos.map((p) => p.id).join();

function AlbumEditor({ client, start, onSaved, onClose }) {
  const { job, finished } = useJob();
  const [saved, setSaved] = useState(start.id ? start : null); // what the database has
  const [album, setAlbum] = useState(start);
  const [picking, setPicking] = useState(false);
  const [preview, setPreview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [drag, setDrag] = useState(null);
  const [exporting, setExporting] = useState(false); // an export was started here
  const [info, setInfo] = useState(null); // { folder, status }

  const id = saved?.id;
  const dirty = !saved || !same(saved, album);
  const cover = album.photos.some((p) => p.id === album.cover) ? album.cover : album.photos[0]?.id;
  const set = (change) => setAlbum((a) => ({ ...a, ...change }));

  // folder and export state, again after each job
  useEffect(() => {
    if (!id) return undefined;
    let alive = true;
    api(`/api/albums/${id}`).then((a) => alive && setInfo(a)).catch(() => {});
    return () => { alive = false; };
  }, [id, saved, finished]);

  const move = (from, to) => {
    if (from === to || to < 0 || to >= album.photos.length) return;
    const photos = [...album.photos];
    photos.splice(to, 0, ...photos.splice(from, 1));
    set({ photos });
  };

  // returns the album's id, or null if it could not be saved
  const save = async () => {
    if (!dirty) return id;
    setBusy(true);
    try {
      const body = { name: album.name, cover: album.cover, photos: album.photos.map((p) => p.id) };
      const a = await api(id ? `/api/albums/${id}` : `/api/clients/${client.id}/albums`, { method: id ? 'PUT' : 'POST', body });
      const now = { id: a.id, name: a.name, photos: a.photos, cover: a.cover_photo_id };
      setSaved(now);
      setAlbum(now);
      onSaved();
      return a.id;
    } catch (e) {
      alert(e.message);
      return null;
    } finally {
      setBusy(false);
    }
  };

  const exportAlbum = async () => {
    const albumId = await save();
    if (!albumId) return;
    try {
      await api(`/api/albums/${albumId}/export`, { method: 'POST' });
      setExporting(true);
    } catch (e) {
      alert(e.message);
    }
  };

  const remove = async () => {
    if (!confirm(`Delete the album "${saved.name}" from the app?\n\nYour photos and an exported folder are NOT deleted.`)) return;
    try {
      await api(`/api/albums/${id}`, { method: 'DELETE' });
      onClose();
    } catch (e) {
      alert(e.message);
    }
  };
  const back = () => { if (!dirty || confirm('Leave without saving this album?')) onClose(); };
  const reveal = () => api(`/api/albums/${id}/reveal`, { method: 'POST' }).catch((e) => alert(e.message));

  const running = job.running && job.kind === 'album';
  const failed = exporting && !job.running && job.kind === 'album' && job.exitCode !== 0;
  const ready = album.name.trim() && album.photos.length > 0;

  return (
    <section>
      <div className="review-bar">
        <button className="btn ghost" onClick={back}><Icon name="left" size={16} /> All albums</button>
        <div className="head-actions">
          {id && <button className="btn danger" disabled={busy || running} onClick={remove}>Delete album</button>}
          <button className="btn" disabled={!album.photos.length} onClick={() => setPreview(true)}>Preview</button>
          <button className="btn" disabled={!ready || !dirty || busy} onClick={save}>{dirty ? 'Save album' : 'Saved'}</button>
          <button className="btn green" disabled={!ready || busy || job.running} onClick={exportAlbum}
            title={job.running ? `Wait for "${job.title}" to finish` : 'Copy the photos to a folder and make a PDF'}>
            <Icon name="download" size={16} /> Export folder and PDF
          </button>
        </div>
      </div>

      <label className="field album-name">
        <span>Album name</span>
        <input type="text" autoFocus={!start.id} maxLength={80} value={album.name} placeholder="e.g. Wedding highlights" onChange={(e) => set({ name: e.target.value })} />
      </label>

      {running && <div className="notice">Exporting: {job.done} of {job.total || album.photos.length} photos</div>}
      {failed && <div className="form-error">{job.error}</div>}
      {!running && info?.folder && (
        <div className="notice album-exported">
          <span>{info.status === 'exported' && !dirty ? 'Exported to' : 'Changed since the last export to'} <span className="mono">{info.folder}</span></span>
          <button className="btn small-btn" onClick={reveal}>Open folder</button>
        </div>
      )}

      <div className="review-bar">
        <span className="muted small">{plural(album.photos.length, 'photo')}. Drag photos or use the arrows to change the order.</span>
        <button className="btn" onClick={() => setPicking(true)}><Icon name="plus" size={16} /> Add photos</button>
      </div>
      <div className="review-grid">
        {album.photos.map((p, i) => (
          <figure key={p.id} draggable className={`review-card album-photo ${p.id === cover ? 'picked' : ''} ${drag === i ? 'dragging' : ''}`}
            onDragStart={(e) => { setDrag(i); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', String(p.id)); }}
            onDragOver={(e) => { if (drag !== null) e.preventDefault(); }}
            onDrop={(e) => { e.preventDefault(); if (drag !== null) move(drag, i); setDrag(null); }}
            onDragEnd={() => setDrag(null)}>
            <span className="album-img" title={p.name} style={{ backgroundImage: `url(${previewUrl(p.id)})` }} />
            <span className="album-number">{i + 1}</span>
            <figcaption>
              <span className="album-arrows">
                <button className="icon-btn" aria-label={`Move ${p.name} earlier`} disabled={i === 0} onClick={() => move(i, i - 1)}><Icon name="left" size={15} /></button>
                <button className="icon-btn" aria-label={`Move ${p.name} later`} disabled={i === album.photos.length - 1} onClick={() => move(i, i + 1)}><Icon name="chevron" size={15} /></button>
              </span>
              {p.id === cover ? <span className="badge purple">Cover</span> : <button className="btn small-btn" onClick={() => set({ cover: p.id })}>Set cover</button>}
              <button className="icon-btn" aria-label={`Remove ${p.name} from the album`} title="Remove from the album" onClick={() => set({ photos: album.photos.filter((x) => x.id !== p.id) })}><Icon name="close" size={15} /></button>
            </figcaption>
          </figure>
        ))}
      </div>

      {picking && (
        <PhotoPicker clientId={client.id} have={album.photos.map((p) => p.id)} onClose={() => setPicking(false)}
          onAdd={(list) => { set({ photos: [...album.photos, ...list.map(({ id: pid, name }) => ({ id: pid, name }))] }); setPicking(false); }} />
      )}
      {preview && <AlbumPreview name={album.name} cover={cover} photos={album.photos} onClose={() => setPreview(false)} />}
    </section>
  );
}

// the pages as they will be in the PDF: the cover with the name, then one photo per page
function AlbumPreview({ name, cover, photos, onClose }) {
  const [page, setPage] = useState(0);
  const last = photos.length;
  const go = (d) => setPage((p) => Math.min(last, Math.max(0, p + d)));

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'ArrowLeft') go(-1);
      if (e.key === 'ArrowRight') go(1);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  });

  return (
    <Modal width={900} onClose={onClose}>
      <div className="modal-head">
        <h2>{name.trim() || 'Untitled album'}</h2>
        <button className="icon-btn" aria-label="Close" onClick={onClose}><Icon name="close" /></button>
      </div>
      <div className="album-page">
        <img src={previewUrl(page === 0 ? cover : photos[page - 1].id)} alt={page === 0 ? 'Cover' : photos[page - 1].name} />
        {page === 0 && <div className="album-page-title">{name.trim() || 'Untitled album'}</div>}
      </div>
      <div className="modal-actions spread">
        <button className="btn" disabled={page === 0} onClick={() => go(-1)}>Previous</button>
        <span className="muted">{page === 0 ? 'Cover' : `Photo ${page} of ${last}`}</span>
        <button className="btn" disabled={page === last} onClick={() => go(1)}>Next</button>
      </div>
    </Modal>
  );
}
