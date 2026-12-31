import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, personName, plural, useApi } from '../api.js';
import FaceCrop from './FaceCrop.jsx';

// "Maybe the same person": pairs of people whose average faces are close, but not close enough to
// be put together by themselves (backend: people_suggest.go). Same person = merge (the smaller one
// goes into the bigger one); Not the same = never suggested again.
export default function MergeSuggestions({ clientId, refresh, onChanged }) {
  const [changed, setChanged] = useState(0);
  const suggestions = useApi(`/api/clients/${clientId}/people-suggestions`, `${refresh}-${changed}`);
  const people = useApi(`/api/people?client=${clientId}`, `${refresh}-${changed}`);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const pairs = suggestions.data?.pairs || [];
  const byId = Object.fromEntries((people.data || []).map((p) => [p.cluster, p]));
  const shown = pairs.filter((x) => byId[x.a] && byId[x.b]);
  if (!shown.length) return null;

  const done = () => { setChanged((n) => n + 1); onChanged?.(); };
  const merge = async (pair) => {
    const [a, b] = [byId[pair.a], byId[pair.b]];
    // the one with fewer photos goes into the other; a typed name is kept either way (server)
    const [from, into] = a.photos > b.photos ? [b, a] : [a, b];
    const warn = pair.shared ? `\n\nCareful: both are in ${plural(pair.shared, 'photo')} together, which usually means two people.` : '';
    if (!confirm(`Put ${personName(from)} together with ${personName(into)}?${warn}\n\nThis cannot be undone.`)) return;
    setBusy(true);
    try {
      await api(`/api/people/${from.cluster}/merge`, { method: 'POST', body: { into: into.cluster, sure: true } });
      done();
    } catch (e) {
      alert(e.message);
    } finally {
      setBusy(false);
    }
  };
  const notSame = async (pair) => {
    setBusy(true);
    try {
      await api(`/api/people/${pair.a}/not-same`, { method: 'POST', body: { other: pair.b } });
      done();
    } catch (e) {
      alert(e.message);
    } finally {
      setBusy(false);
    }
  };

  const face = (p) => (
    <Link className="pair-face" to={`/person/${p.cluster}`} title="Open their photos">
      <FaceCrop photoId={p.photo_id} bbox={p.bbox} size={64} />
      <span className="face-pick-name">{personName(p)}</span>
      <span className="muted small">{plural(p.photos, 'photo')}</span>
    </Link>
  );

  return (
    <div className="merge-suggest">
      <button className="btn" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        {open ? 'Hide' : 'Show'} {plural(shown.length, 'pair')} that may be the same person
      </button>
      {open && (
        <div className="pair-list">
          {shown.map((x) => (
            <div key={`${x.a}-${x.b}`} className="pair-card">
              {face(byId[x.a])}
              <div className="pair-mid">
                <span className="pair-score">{Math.round(x.similarity * 100)}% alike</span>
                {x.shared > 0 && <span className="muted small">together in {plural(x.shared, 'photo')}</span>}
                <button className="btn primary" disabled={busy} onClick={() => merge(x)}>Same person</button>
                <button className="btn" disabled={busy} onClick={() => notSame(x)}>Not the same</button>
              </div>
              {face(byId[x.b])}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
