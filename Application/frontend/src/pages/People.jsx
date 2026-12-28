import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, fmtNum, fmtPhone, labelText, personName, plural, previewUrl, useApi } from '../api.js';
import FaceCrop from '../components/FaceCrop.jsx';
import Icon from '../components/Icon.jsx';
import Loader from '../components/Loader.jsx';
import Modal from '../components/Modal.jsx';
import { PeopleSearch, PersonName } from '../components/PeopleGrid.jsx';
import { Lightbox, PagedPhotos } from '../components/PhotoGrid.jsx';

// ---------- Search by face ----------
// Give a photo of someone (choose, drop or paste), pick their face, and every photo in every
// client is checked against it. Or start from someone already found (?person=<cluster>).

export function SearchPage() {
  const [params, setParams] = useSearchParams();
  const person = params.get('person');
  const [upload, setUpload] = useState(null); // { url, token, width, height, faces }
  const [face, setFace] = useState(null);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState(null);
  const [result, setResult] = useState({ loading: false, data: null });

  const readPhoto = useCallback(async (file) => {
    if (!file) return;
    if (!file.type.startsWith('image/')) { setError('That is not a photo. Use a JPG or PNG.'); return; }
    setError(null);
    setReading(true);
    setResult({ loading: false, data: null });
    setParams({}, { replace: true });
    const url = URL.createObjectURL(file);
    try {
      const small = await shrink(file);
      const res = await fetch('/api/face-search/upload', { method: 'POST', headers: { 'Content-Type': small.type }, body: small });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `${res.status} ${res.statusText}`);
      setUpload({ ...data, url });
      if (!data.faces.length) {
        setError('No clear face was found in this photo. Use one where the face is clearly visible and not too small.');
        setFace(null);
      } else {
        // the biggest face first
        const biggest = [...data.faces].sort((a, b) => b.box[2] * b.box[3] - a.box[2] * a.box[3])[0];
        setFace(biggest.index);
      }
    } catch (e) {
      setError(e.message);
      setUpload(null);
    } finally {
      setReading(false);
    }
  }, [setParams]);

  // paste a photo anywhere on the page
  useEffect(() => {
    const onPaste = (e) => {
      const file = [...(e.clipboardData?.files || [])].find((f) => f.type.startsWith('image/'));
      if (file) readPhoto(file);
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [readPhoto]);

  // run the search
  useEffect(() => {
    let body = null;
    if (person) body = { cluster: Number(person) };
    else if (upload?.token && face !== null) body = { token: upload.token, face };
    if (!body) return undefined;
    let alive = true;
    setResult({ loading: true, data: null });
    api('/api/face-search', { method: 'POST', body })
      .then((data) => alive && setResult({ loading: false, data }))
      .catch((e) => alive && setResult({ loading: false, data: null, error: e.message }));
    return () => { alive = false; };
  }, [person, upload?.token, face]);

  const reset = () => {
    setUpload(null);
    setFace(null);
    setError(null);
    setResult({ loading: false, data: null });
    setParams({}, { replace: true });
  };

  const searching = person || upload;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Search by face</h1>
          <p className="sub">Find every photo of a person, in every client. Each result shows the face that matched and how similar it is.</p>
        </div>
        {searching && <button className="btn" onClick={reset}><Icon name="search" size={16} /> New search</button>}
      </div>

      {!searching && <DropZone reading={reading} onFile={readPhoto} />}
      {error && <div className="form-error" style={{ marginBottom: 16 }}>{error}</div>}

      {upload && <QueryPhoto upload={upload} face={face} onFace={setFace} />}
      {person && <QueryPerson cluster={Number(person)} />}

      {searching && (
        result.loading ? <div className="empty">Comparing with every face…</div>
          : result.error ? <div className="form-error">{result.error}</div>
            : result.data && <Results data={result.data} personSearch={!!person} />
      )}

      {!searching && !reading && <KnownPeople onPick={(cluster) => setParams({ person: cluster })} />}
    </>
  );
}

// Big camera photos (10-20 MB) are made 1600 px on the long side in the browser first: the face
// engine works at that size anyway, so this only saves upload and decoding time.
// The browser applies the photo's rotation tag, so the copy is already upright.
const WORK_SIZE = 1600;
async function shrink(file) {
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, WORK_SIZE / Math.max(bmp.width, bmp.height));
    if (scale === 1 && file.size < 3_000_000) return file;
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
    bmp.close?.();
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.92));
    return blob || file;
  } catch {
    return file; // a format the browser cannot draw: send it as it is
  }
}

function DropZone({ reading, onFile }) {
  const input = useRef(null);
  const [over, setOver] = useState(false);
  return (
    <div
      className={`dropzone ${over ? 'over' : ''}`}
      onDragOver={(e) => { e.preventDefault(); setOver(true); }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => { e.preventDefault(); setOver(false); onFile(e.dataTransfer.files[0]); }}
    >
      <input ref={input} type="file" accept="image/*" hidden onChange={(e) => { onFile(e.target.files[0]); e.target.value = ''; }} />
      {reading ? (
        <>
          <span className="spinner" />
          <b>Looking for faces…</b>
          <span className="muted">The first search takes a little longer while the face models load.</span>
        </>
      ) : (
        <>
          <div className="drop-icon"><Icon name="user" size={26} /></div>
          <b>Drop a photo of the person here</b>
          <span className="muted">or paste it (Ctrl+V). A clear, front-facing photo works best.</span>
          <button className="btn primary" onClick={() => input.current.click()}>Choose a photo</button>
        </>
      )}
    </div>
  );
}

// the photo given, with a box on each face found; click a box to search for that face
function QueryPhoto({ upload, face, onFace }) {
  return (
    <div className="query">
      <div className="query-photo">
        <img src={upload.url} alt="Photo searched" />
        {upload.faces.map((f) => {
          const [x, y, w, h] = f.box;
          const style = {
            left: `${(x / upload.width) * 100}%`, top: `${(y / upload.height) * 100}%`,
            width: `${(w / upload.width) * 100}%`, height: `${(h / upload.height) * 100}%`,
          };
          return <button key={f.index} className={`qbox ${f.index === face ? 'on' : ''}`} style={style} title="Search for this face" onClick={() => onFace(f.index)} />;
        })}
      </div>
      <div className="query-info">
        <b>{upload.faces.length === 1 ? '1 face found' : `${upload.faces.length} faces found`}</b>
        <span className="muted small">
          {upload.faces.length > 1 ? 'Click a face to search for that person.' : upload.faces.length ? 'Searching for this face.' : ''}
        </span>
      </div>
    </div>
  );
}

function QueryPerson({ cluster }) {
  const people = useApi('/api/people');
  const p = people.data?.find((x) => x.cluster === cluster);
  if (!p) return null;
  return (
    <div className="query">
      <FaceCrop photoId={p.photo_id} bbox={p.bbox} size={64} />
      <div className="query-info">
        <b>{personName(p)}</b>
        <span className="muted small">Searching with the average of all {plural(p.photos, 'photo')} of this person{p.client_name ? ` in ${p.client_name}` : ''}.</span>
      </div>
    </div>
  );
}

function Results({ data, personSearch }) {
  const [client, setClient] = useState('');
  const [showPossible, setShowPossible] = useState(false);
  const [open, setOpen] = useState(null);

  const clients = [...new Map(data.results.map((r) => [r.client_id, r.client_name])).entries()];
  const shown = data.results.filter((r) => !client || String(r.client_id) === client);
  const strong = shown.filter((r) => r.strong);
  const possible = shown.filter((r) => !r.strong);
  const list = showPossible ? [...strong, ...possible] : strong;

  if (!data.results.length) {
    return (
      <div className="empty-state">
        <b>No matches</b>
        <span className="muted">Checked {fmtNum(data.searched)} faces in your clients' photos. Nobody looks like this person.</span>
      </div>
    );
  }

  return (
    <>
      <div className="result-head">
        <div>
          <b>{plural(strong.length, 'photo')}</b> <span className="muted">strong match{strong.length === 1 ? '' : 'es'}</span>
          {possible.length > 0 && <span className="muted"> · {fmtNum(possible.length)} possible</span>}
          <span className="muted small"> · checked {fmtNum(data.searched)} faces</span>
        </div>
        {clients.length > 1 && (
          <div className="chips">
            <button className={`chip ${client === '' ? 'on' : ''}`} onClick={() => setClient('')}>All clients</button>
            {clients.map(([id, name]) => (
              <button key={id} className={`chip ${client === String(id) ? 'on' : ''}`} onClick={() => setClient(String(id))}>{name}</button>
            ))}
          </div>
        )}
      </div>

      {strong.length === 0 && !showPossible && <div className="muted" style={{ margin: '6px 0 14px' }}>No strong matches.</div>}

      {list.length > 0 && <MatchFolders list={list} />}

      <div className="result-grid">
        {list.map((r, i) => (
          <button key={r.photo_id} className={`result ${r.strong ? '' : 'weak'}`} onClick={() => setOpen(i)} title={`${r.name} · ${r.client_name}`}>
            <img loading="lazy" src={previewUrl(r.photo_id)} alt={r.name} />
            <span className="result-face"><FaceCrop photoId={r.photo_id} bbox={r.bbox} size={34} /></span>
            <span className={`score ${r.strong ? 'strong' : ''}`}>{Math.round(r.similarity * 100)}%</span>
            <span className="result-meta" title={r.sorted_folder || r.folder}>
              {r.client_name}{r.event_label ? ` › ${labelText(r.event_label)}` : ''}
              {personSearch && !r.same_person && <em> · new</em>}
            </span>
          </button>
        ))}
      </div>

      {possible.length > 0 && (
        <div className="possible-toggle">
          <button className="btn" onClick={() => setShowPossible((v) => !v)}>
            {showPossible ? 'Hide possible matches' : `Show ${plural(possible.length, 'possible match', 'possible matches')}`}
          </button>
          <span className="muted small">Possible matches look alike but are less certain. Check them by eye.</span>
        </div>
      )}

      <p className="muted small explain">
        The small circle is the face that matched. The % says how alike it is to the face searched for
        {data.confirmedBy >= 2 ? ` and to the ${data.confirmedBy} closest matches, which agree with each other (a look-alike resembles one photo, not all of them)` : ''}.
        {' '}{Math.round(data.strong * 100)}% or more is a strong match; {Math.round(data.possible * 100)}–{Math.round(data.strong * 100) - 1}% is possible: check those by eye.
        Twins, small children, and blurry or side-on faces can still be confused.
      </p>

      {open !== null && (
        <Lightbox photos={list.map((r) => ({ id: r.photo_id, name: r.name }))} index={open} onIndex={setOpen} onClose={() => setOpen(null)} />
      )}
    </>
  );
}

// the folders the matching photos are in, with a button that opens each one in Explorer
// (the first matching photo there is selected)
const folderName = (f) => f.split(/[\\/]/).filter(Boolean).slice(-2).join('\\');
function MatchFolders({ list }) {
  const group = (key) => {
    const m = new Map();
    for (const r of list) {
      if (!r[key]) continue;
      const g = m.get(r[key]) || { folder: r[key], first: r.photo_id, count: 0 };
      g.count += 1;
      m.set(r[key], g);
    }
    return [...m.values()].sort((a, b) => b.count - a.count);
  };
  const sorted = group('sorted_folder');
  const originals = group('folder');
  const open = (id, where) => api(`/api/photos/${id}/reveal`, { method: 'POST', body: { where } }).catch((e) => alert(e.message));
  const rows = (items, where) => items.map((g) => (
    <div key={g.folder} className="match-folder">
      <Icon name="folder" size={18} />
      <span className="match-folder-name" title={g.folder}><b>{folderName(g.folder)}</b><span className="muted small mono">{g.folder}</span></span>
      <span className="count">{fmtNum(g.count)}</span>
      <button className="btn small-btn" onClick={() => open(g.first, where)}><Icon name="external" size={14} /> Open</button>
    </div>
  ));
  return (
    <div className="panel match-folders">
      <h3>Folders with these photos</h3>
      {sorted.length > 0 && <><div className="viewer-label first">Sorted folders</div>{rows(sorted, 'sorted')}</>}
      <div className={`viewer-label ${sorted.length ? '' : 'first'}`}>Original folders</div>
      {rows(originals, 'original')}
    </div>
  );
}

function KnownPeople({ onPick }) {
  const [q, setQ] = useState('');
  const people = useApi(`/api/people?q=${encodeURIComponent(q)}`);
  return (
    <Loader state={people}>
      {(list) => (list.length > 0 || q) && (
        <>
          <h2 className="section-title">Or start from someone already found</h2>
          <PeopleSearch onSearch={setQ} />
          {list.length === 0 && <div className="empty">Nobody found for “{q}”.</div>}
          <div className="face-picks">
            {list.map((p) => (
              <button key={p.cluster} className="face-pick" onClick={() => onPick(p.cluster)} title={`${personName(p)} · ${p.client_name}`}>
                <FaceCrop photoId={p.photo_id} bbox={p.bbox} size={64} />
                <span className="face-pick-name">{personName(p)}</span>
                <span className="muted small">{plural(p.photos, 'photo')}</span>
              </button>
            ))}
          </div>
        </>
      )}
    </Loader>
  );
}

// ---------- one person's photos ----------

export function PersonPage() {
  const { cluster } = useParams();
  const people = useApi('/api/people');
  const navigate = useNavigate();
  const [merging, setMerging] = useState(false);
  const undo = (p) => {
    if (!confirm(`Undo the link with the guest "${p.guest_name}"?\n\nA name that came from the guest is removed; a name you typed stays.`)) return;
    api(`/api/guest-links/${p.link_id}/undo`, { method: 'POST' }).then(people.reload).catch((e) => alert(e.message));
  };
  return (
    <Loader state={people}>
      {(list) => {
        const p = list.find((x) => String(x.cluster) === cluster) || { cluster: Number(cluster), photos: 0 };
        return (
          <>
            <div className="crumbs">
              {p.client_id ? <><Link to="/">Clients</Link> › <Link to={`/client/${p.client_id}?tab=people`}>{p.client_name}</Link></> : <Link to="/search">Search by face</Link>}
            </div>
            <div className="page-head">
              <div className="person-head">
                <FaceCrop photoId={p.photo_id} bbox={p.bbox} size={84} />
                <div>
                  <h1><PersonName key={`${p.cluster} ${p.name}`} person={p} onSaved={people.reload} className="person-title" /></h1>
                  <p className="sub">{plural(p.photos, 'photo')} · click the name to change it. The client folder's People\ uses this name.</p>
                </div>
              </div>
              {p.photos > 0 && (
                <div className="head-actions">
                  <button className="btn" onClick={() => setMerging(true)}>Same person as…</button>
                  <button className="btn primary" onClick={() => navigate(`/search?person=${p.cluster}`)}>
                    <Icon name="search" size={16} /> Find in all clients
                  </button>
                </div>
              )}
            </div>
            {p.link_id && (
              <div className="notice">
                Linked to the guest <b>{p.guest_name}</b>, <span className="mono">{fmtPhone(p.guest_phone)}</span> ({p.link_status === 'auto' ? 'by itself, a clear match' : 'approved by you'}).
                {' '}<button className="btn small-btn" onClick={() => undo(p)}>Undo link</button> <Link to="/guests"><u>All guests</u></Link>
              </div>
            )}
            {merging && <MergeDialog person={p} people={list} onClose={() => setMerging(false)}
              onMerged={(into) => { setMerging(false); people.reload(); navigate(`/person/${into}`, { replace: true }); }} />}
            <PagedPhotos key={cluster} query={{ person: cluster }} />
          </>
        );
      }}
    </Loader>
  );
}

// two groups that are one person: pick the other one, this one becomes part of it
function MergeDialog({ person, people, onClose, onMerged }) {
  const [find, setFind] = useState('');
  const [busy, setBusy] = useState(false);
  const others = people.filter((x) => x.client_id === person.client_id && x.cluster !== person.cluster
    && personName(x).toLowerCase().includes(find.trim().toLowerCase()));

  const merge = async (other, sure = false) => {
    if (!sure && !confirm(`Is ${personName(person)} the same person as ${personName(other)}?\n\nTheir photos are put together. This cannot be undone.`)) return;
    setBusy(true);
    try {
      const r = await api(`/api/people/${person.cluster}/merge`, { method: 'POST', body: { into: other.cluster, sure } });
      if (r.ok) { onMerged(r.cluster); return; }
      if (confirm(`Both are together in ${plural(r.shared, 'photo')}, so they are probably two different people.\n\nMerge them anyway?`)) {
        await merge(other, true);
      }
    } catch (e) {
      alert(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal onClose={onClose} width={720}>
      <h2>Who is the same person as {personName(person)}?</h2>
      <input className="merge-find" autoFocus value={find} placeholder="Find a name or number" onChange={(e) => setFind(e.target.value)} />
      <div className="face-picks merge-picks">
        {others.map((x) => (
          <button key={x.cluster} className="face-pick" disabled={busy} onClick={() => merge(x)}>
            <FaceCrop photoId={x.photo_id} bbox={x.bbox} size={64} />
            <span className="face-pick-name">{personName(x)}</span>
            <span className="muted small">{plural(x.photos, 'photo')}</span>
          </button>
        ))}
        {others.length === 0 && <span className="muted">Nobody found.</span>}
      </div>
      <button className="btn" onClick={onClose}>Cancel</button>
    </Modal>
  );
}
