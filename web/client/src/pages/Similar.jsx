import { useState } from 'react';
import { api, fmtDate, fmtNum, plural, useApi } from '../api.js';
import Icon from '../components/Icon.jsx';
import { Lightbox, MoveBar, Thumb } from '../components/PhotoGrid.jsx';

// Similar photos (burst shots) of one client, with the best one of each group first.
// Two views: the groups themselves, and "Best photos" = the best of every group plus all
// photos that have nothing similar. Nothing here moves or deletes a file.

const PAGE = { groups: 30, best: 120 }; // groups / photos drawn at a time

export function useSimilar(clientId, refresh) {
  const [changed, setChanged] = useState(0);
  const state = useApi(`/api/similar?client=${clientId}`, `${refresh}-${changed}`);
  return { state, reload: () => setChanged((n) => n + 1) };
}

const byTime = (a, b) => String(a.taken_at ?? '9').localeCompare(String(b.taken_at ?? '9')) || a.id - b.id;

// the best photo of every similar group, plus every photo with nothing similar
export const bestPhotos = ({ groups, singles }) => [...groups.map((g) => g.members[0]), ...singles].sort(byTime);

export function SimilarTab({ clientId, data, onChanged }) {
  const [view, setView] = useState('groups');
  const [sel, setSel] = useState(null); // Set of ticked photo ids while selecting best photos
  const [count, setCount] = useState(PAGE.groups);
  const [open, setOpen] = useState(null); // { photos, index }
  const [busy, setBusy] = useState(false);

  const { groups, singles, ungrouped } = data;
  const best = bestPhotos(data);
  const list = view === 'groups' ? groups : best;
  const shown = list.slice(0, count);
  const show = (next) => { setView(next); setCount(PAGE[next]); setSel(null); };
  const selectAllBest = () => { show('best'); setSel(new Set(best.map((p) => p.id))); };
  const toggle = (id) => setSel((old) => {
    const next = new Set(old);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  // the ticked photos join the Best Photos group (Albums tab); nothing is moved on disk
  const addToGroup = async () => {
    setBusy(true);
    try {
      await api(`/api/clients/${clientId}/best-group/photos`, { method: 'POST', body: { ids: [...sel], add: true } });
      alert(`${plural(sel.size, 'photo')} added to the Best Photos group (Albums tab).`);
      setSel(null);
    } catch (e) {
      alert(e.message);
    } finally {
      setBusy(false);
    }
  };

  const choose = async (body) => {
    setBusy(true);
    try {
      await api('/api/similar/best', { method: 'POST', body });
    } catch (e) {
      alert(e.message);
    } finally {
      setBusy(false);
      onChanged();
    }
  };

  return (
    <>
      {ungrouped > 0 && (
        <div className="notice">{plural(ungrouped, 'photo')} not compared yet. Run “Picking the best photos” in Settings.</div>
      )}
      <div className="review-bar">
        <div className="seg">
          {[['groups', 'Similar groups', groups.length], ['best', 'Best photos', best.length]].map(([key, label, n]) => (
            <button key={key} className={view === key ? 'on' : ''} aria-pressed={view === key} onClick={() => show(key)}>
              {label} <span className="count">{fmtNum(n)}</span>
            </button>
          ))}
        </div>
        <span className="muted small">
          {view === 'groups' ? 'Photos taken within a few seconds that look alike' : 'The best of each group, and photos with nothing similar'}
        </span>
        <span className="grow" />
        {sel === null && best.length > 0 && (
          <button className="btn" onClick={selectAllBest}><Icon name="check" size={16} /> Select all best photos</button>
        )}
      </div>
      {sel !== null && (
        <MoveBar ids={[...sel]} allIds={best.map((p) => p.id)} setPicked={setSel} onCancel={() => setSel(null)}
          onMoved={() => { setSel(null); onChanged(); }}>
          <button className="btn primary" disabled={!sel.size || busy} onClick={addToGroup}>
            <Icon name="plus" size={16} /> Add to Best Photos group
          </button>
        </MoveBar>
      )}

      {!shown.length && (
        <div className="empty-state">
          <div className="ok-dot"><Icon name="check" size={22} /></div>
          <b>{view === 'groups' ? 'No similar photos found' : 'No photos yet'}</b>
        </div>
      )}

      {view === 'groups' && shown.length > 0 && (
        <div className="events">
          {shown.map((g) => (
            <SimilarGroup key={g.group_id} members={g.members} busy={busy} onChoose={choose}
              onOpen={(index) => setOpen({ photos: g.members, index })} />
          ))}
        </div>
      )}
      {view === 'best' && shown.length > 0 && (
        <div className="photo-grid">
          {shown.map((p, i) => (
            <Thumb key={p.id} id={p.id} name={p.name} selected={sel ? sel.has(p.id) : undefined}
              onClick={() => (sel ? toggle(p.id) : setOpen({ photos: shown, index: i }))} />
          ))}
        </div>
      )}

      {list.length > count && (
        <div className="pager"><button className="btn" onClick={() => setCount(count + PAGE[view])}>Show more ({fmtNum(list.length - count)} left)</button></div>
      )}
      {open && (
        <Lightbox photos={open.photos} index={open.index} onIndex={(index) => setOpen((o) => ({ ...o, index }))} onClose={() => setOpen(null)} />
      )}
    </>
  );
}

function SimilarGroup({ members, busy, onChoose, onOpen }) {
  const [first] = members; // the server puts the best photo first
  return (
    <section className="event-row">
      <div className="event-head">
        <b>{plural(members.length, 'similar photo')}</b>
        {first.taken_at && <span className="muted">{fmtDate(first.taken_at)}</span>}
        {first.picked_best && (
          <button className="btn small-btn" disabled={busy} title="Forget your choice and use the highest score"
            onClick={() => onChoose({ id: first.id, auto: true })}>Use score instead</button>
        )}
      </div>
      <div className="review-grid">
        {members.map((p, i) => (
          <figure key={p.id} className={`review-card ${i === 0 ? 'picked' : ''}`}>
            <Thumb id={p.id} name={p.name} onClick={() => onOpen(i)} />
            <figcaption>
              <span className="muted small" title="Sharpness 60, open eyes 25, exposure 15">
                {p.best_score === null ? 'No score' : `Score ${Math.round(p.best_score)}`}{p.picked_best ? ' · your choice' : ''}
              </span>
              {i === 0
                ? <span className="badge green">Best photo</span>
                : <button className="btn small-btn" disabled={busy} onClick={() => onChoose({ id: p.id })}>Make best</button>}
            </figcaption>
          </figure>
        ))}
      </div>
    </section>
  );
}
