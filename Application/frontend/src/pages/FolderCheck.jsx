import { useState } from 'react';
import { api, labelText, plural, useApi } from '../api.js';
import Loader from '../components/Loader.jsx';
import { Lightbox, Thumb } from '../components/PhotoGrid.jsx';

// "Check folders" tab: the photos sorting was not sure about. "review" = main folder clear, sub-folder
// not (e.g. marriage, but wedding or biday?); "unsorted" = main folder not clear. Each photo shows the
// model's two best guesses (classify_events.py keeps them in photos.folder_scores): one click moves it
// there. A photo you move stays there when sorting runs again, and ai/tune_folders.py learns from it.

export const checkCount = (client) => client.events
  .filter((e) => e.label === 'review' || e.label === 'unsorted')
  .reduce((n, e) => n + e.photos, 0);

const pct = (x) => (x == null ? '' : ` ${Math.round(x * 100)}%`);

// up to two folders to offer, best first: [{ label, score }]
export function guesses(scores, folder) {
  if (!scores?.main) return [];
  const out = [];
  if (scores.sub) {
    out.push({ label: `${scores.main}/${scores.sub}`, score: scores.sub_score });
    if (folder === 'review' && scores.sub_2nd) out.push({ label: `${scores.main}/${scores.sub_2nd}`, score: scores.sub_2nd_score });
  } else {
    out.push({ label: scores.main, score: scores.main_score });
  }
  if (folder === 'unsorted' && scores.main_2nd) out.push({ label: scores.main_2nd, score: scores.main_2nd_score });
  return out.slice(0, 2);
}

export function FolderCheckTab({ client, onChanged }) {
  const [refresh, setRefresh] = useState(0);
  const review = useApi(`/api/photos?client=${client.id}&label=review&limit=500`, refresh);
  const unsorted = useApi(`/api/photos?client=${client.id}&label=unsorted&limit=500`, refresh);
  const [gone, setGone] = useState(new Set()); // moved just now: hidden at once
  const [busy, setBusy] = useState(null);
  const [open, setOpen] = useState(null); // { photos, index }

  const moveTo = async (id, label) => {
    setBusy(id);
    try {
      await api('/api/photos/move', { method: 'POST', body: { ids: [id], label } });
      setGone((g) => new Set(g).add(id));
      onChanged?.();
    } catch (e) {
      alert(e.message);
    } finally {
      setBusy(null);
    }
  };

  const section = (state, folder, title, help) => (
    <Loader state={state}>
      {(data) => {
        const photos = data.photos.filter((p) => !gone.has(p.id));
        if (!photos.length) return null;
        return (
          <section className="check-section">
            <h3>{title} <span className="muted">· {plural(photos.length, 'photo')}</span></h3>
            <p className="muted small">{help}</p>
            <div className="check-grid">
              {photos.map((p, i) => (
                <figure key={p.id} className="check-card">
                  <Thumb id={p.id} name={p.name} onClick={() => setOpen({ photos, index: i })} />
                  <figcaption>
                    {guesses(p.folder_scores, folder).map((g) => (
                      <button key={g.label} className="chip" disabled={busy === p.id} title={`Move to ${labelText(g.label)}`}
                        onClick={() => moveTo(p.id, g.label)}>
                        {labelText(g.label)}<span className="muted">{pct(g.score)}</span>
                      </button>
                    ))}
                    <button className="chip dashed" onClick={() => setOpen({ photos, index: i })}>Other folder…</button>
                  </figcaption>
                </figure>
              ))}
            </div>
          </section>
        );
      }}
    </Loader>
  );

  const left = [review, unsorted].reduce((n, s) => n + (s.data?.photos.filter((p) => !gone.has(p.id)).length || 0), 0);
  return (
    <div className="folder-check">
      <p className="muted">
        Photos sorting was not sure about. Click the right folder (the model's best guesses, with how sure it was),
        or open a photo for every folder. Photos you move stay there when sorting runs again.
      </p>
      {section(review, 'review', 'Sub-folder unclear', 'The main folder is clear; which sub-folder is not.')}
      {section(unsorted, 'unsorted', 'Main folder unclear', 'The model could not tell what kind of photo this is.')}
      {review.data && unsorted.data && left === 0 && <div className="empty">Nothing to check: every photo is in a folder.</div>}
      {open && (
        <Lightbox photos={open.photos} index={open.index} onIndex={(index) => setOpen((o) => ({ ...o, index }))}
          onClose={() => { setOpen(null); setGone(new Set()); setRefresh((n) => n + 1); onChanged?.(); }} />
      )}
    </div>
  );
}
