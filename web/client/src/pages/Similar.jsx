import { useEffect, useState } from 'react';
import { api, fmtDate, fmtNum, plural, useApi } from '../api.js';
import Icon from '../components/Icon.jsx';
import { Lightbox, Thumb } from '../components/PhotoGrid.jsx';

// Similar photos (burst shots) of one client. Photos stay in capture-time order: choosing the
// best photo only moves the "Best photo" badge, never a photo or a group, so the page keeps its
// scroll position. Two views: the groups, and "Best photos" = the best of every group plus all
// photos that have nothing similar. Choosing or selecting never moves a file; only "Move the
// rest to Backup" does, after the count is confirmed.

const PAGE = { groups: 30, best: 120 }; // groups / photos drawn at a time

export function useSimilar(clientId, refresh) {
  const [changed, setChanged] = useState(0);
  const state = useApi(`/api/similar?client=${clientId}`, `${refresh}-${changed}`);
  return { state, reload: () => setChanged((n) => n + 1) };
}

const byTime = (a, b) => String(a.taken_at ?? '9').localeCompare(String(b.taken_at ?? '9')) || a.id - b.id;
// the best photos of a group: one or more (the user may pick several)
const bestOf = (g) => {
  const best = g.members.filter((m) => m.best);
  return best.length ? best : g.members.slice(0, 1);
};

// the best photos of every similar group, plus every photo with nothing similar
export const bestPhotos = ({ groups, singles }) => [...groups.flatMap(bestOf), ...singles].sort(byTime);

export function SimilarTab({ clientId, data, onChanged, onMovedToBackup }) {
  const [view, setView] = useState('groups');
  const [count, setCount] = useState(PAGE.groups);
  const [open, setOpen] = useState(null); // { photos, index }
  const [busy, setBusy] = useState(false);
  const [onlyBest, setOnlyBest] = useState(false); // "Select all best photos": the others are hidden
  // the groups as shown; a choice changes them here at once, the reload only confirms it
  const [groups, setGroups] = useState(data.groups);
  useEffect(() => setGroups(data.groups), [data.groups]);

  const { singles, ungrouped } = data;
  const best = bestPhotos({ groups, singles });
  const rest = groups.reduce((n, g) => n + g.members.length - bestOf(g).length, 0);
  const bestInGroups = groups.reduce((n, g) => n + bestOf(g).length, 0);
  const list = view === 'groups' ? groups : best;
  const shown = list.slice(0, count);
  const show = (next) => { setView(next); setCount(PAGE[next]); };

  // "Make best" / "Also best" / "Not best" / "Use score instead": only the badges change, in place
  const choose = async (group, body) => {
    const before = groups;
    if (!body.auto) {
      setGroups((gs) => gs.map((g) => {
        if (g.group_id !== group.group_id) return g;
        const now = new Set(bestOf(g).map((m) => m.id));
        if (body.also === true) now.add(body.id);
        else if (body.also === false) { if (now.size > 1) now.delete(body.id); } else { now.clear(); now.add(body.id); }
        return { ...g, members: g.members.map((m) => ({ ...m, best: now.has(m.id), picked_best: now.has(m.id) })) };
      }));
    }
    setBusy(true);
    try {
      await api('/api/similar/best', { method: 'POST', body });
      onChanged(); // the reload keeps the page as it is (same order), it only fills in the score choice
    } catch (e) {
      setGroups(before);
      alert(e.message);
    } finally {
      setBusy(false);
    }
  };

  const addToGroup = async () => {
    setBusy(true);
    try {
      await api(`/api/clients/${clientId}/best-group/photos`, { method: 'POST', body: { ids: best.map((p) => p.id), add: true } });
      alert(`${plural(best.length, 'best photo')} added to the Best Photos group (Albums tab).`);
    } catch (e) {
      alert(e.message);
    } finally {
      setBusy(false);
    }
  };

  // the only action here that moves files: every photo that is not the best of its group
  const moveRest = async () => {
    if (!rest) return;
    const ok = window.confirm(
      `Move ${plural(rest, 'photo')} to Backup › Similar?\n\n`
      + `These are the photos that are not the best of their group (${plural(groups.length, 'group')}). `
      + 'The best photos of each group stay. The files are moved to backup/similar/, never deleted, '
      + 'and each one can be put back with Restore on the Backup tab.',
    );
    if (!ok) return;
    setBusy(true);
    try {
      const r = await api('/api/similar/backup', { method: 'POST', body: { client: Number(clientId), count: rest, confirm: true } });
      if (r.skipped?.length) alert(`${plural(r.moved, 'photo')} moved. Not moved:\n${r.skipped.slice(0, 10).join('\n')}${r.skipped.length > 10 ? `\n… and ${r.skipped.length - 10} more` : ''}`);
      setOnlyBest(false);
    } catch (e) {
      alert(e.message);
    } finally {
      setBusy(false);
      onChanged();
      onMovedToBackup?.();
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
        {view === 'groups' && groups.length > 0 && (onlyBest
          ? <button className="btn" onClick={() => setOnlyBest(false)}>Show all</button>
          : <button className="btn" onClick={() => setOnlyBest(true)}><Icon name="check" size={16} /> Select all best photos</button>)}
        {rest > 0 && (
          <button className="btn" disabled={busy} onClick={moveRest} title="The photos that are not the best of their group">
            Move the rest to Backup <span className="count">{fmtNum(rest)}</span>
          </button>
        )}
      </div>

      {onlyBest && view === 'groups' && (
        <div className="move-bar">
          <div className="move-bar-top">
            <strong>{plural(bestInGroups, 'best photo')} selected</strong>
            <span className="muted small">{plural(rest, 'other photo')} hidden</span>
            <button className="btn" disabled={busy} onClick={addToGroup}><Icon name="plus" size={16} /> Add to Best Photos group</button>
            <span className="grow" />
            <button className="btn ghost" onClick={() => setOnlyBest(false)}>Show all</button>
          </div>
        </div>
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
            <SimilarGroup key={g.group_id} members={g.members} onlyBest={onlyBest} busy={busy}
              onChoose={(body) => choose(g, body)}
              onOpen={(index) => setOpen({ photos: g.members, index })} />
          ))}
        </div>
      )}
      {view === 'best' && shown.length > 0 && (
        <div className="photo-grid">
          {shown.map((p, i) => <Thumb key={p.id} id={p.id} name={p.name} onClick={() => setOpen({ photos: shown, index: i })} />)}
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

function SimilarGroup({ members, onlyBest, busy, onChoose, onOpen }) {
  const bests = members.filter((m) => m.best);
  const picked = members.some((m) => m.picked_best);
  return (
    <section className="event-row">
      <div className="event-head">
        <b>{plural(members.length, 'similar photo')}</b>
        {members[0].taken_at && <span className="muted">{fmtDate(members[0].taken_at)}</span>}
        {bests.length > 1 && <span className="badge green">{bests.length} best</span>}
        {picked && (
          <button className="btn small-btn" disabled={busy} title="Forget your choices and use the highest score"
            onClick={() => onChoose({ id: (bests[0] || members[0]).id, auto: true })}>Use score instead</button>
        )}
      </div>
      <div className="review-grid">
        {members.map((p, i) => ((onlyBest && !p.best) ? null : (
          <figure key={p.id} className={`review-card ${p.best ? 'picked' : ''}`}>
            <Thumb id={p.id} name={p.name} onClick={() => onOpen(i)} />
            <figcaption>
              <span className="muted small" title="Sharpness 60, open eyes 25, exposure 15">
                {p.best_score === null ? 'No score' : `Score ${Math.round(p.best_score)}`}{p.picked_best ? ' · your choice' : ''}
              </span>
              {p.best ? (
                <span className="best-actions">
                  <span className="badge green">Best photo</span>
                  {bests.length > 1 && (
                    <button className="btn small-btn" disabled={busy} title="No longer one of the best photos"
                      onClick={() => onChoose({ id: p.id, also: false })}>Not best</button>
                  )}
                </span>
              ) : (
                <span className="best-actions">
                  <button className="btn small-btn" disabled={busy} title="Only this one is the best photo"
                    onClick={() => onChoose({ id: p.id })}>Make best</button>
                  <button className="btn small-btn" disabled={busy} title="Keep the best photos and add this one"
                    onClick={() => onChoose({ id: p.id, also: true })}>+ Also best</button>
                </span>
              )}
            </figcaption>
          </figure>
        )))}
      </div>
    </section>
  );
}
