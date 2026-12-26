import { useEffect, useState } from 'react';
import { api, fmtDate, fmtNum, plural, useApi } from '../api.js';
import Icon from '../components/Icon.jsx';
import FaceCrop from '../components/FaceCrop.jsx';
import Modal from '../components/Modal.jsx';
import { Lightbox, Thumb } from '../components/PhotoGrid.jsx';

// Similar photos (burst shots) of one client. Photos stay in capture-time order: choosing the
// best photo only moves the badges, never a photo or a group, so the page keeps its scroll
// position. Two views: the groups, and "Best photos" = the best of every group plus all photos
// that have nothing similar.
//
// A best photo counts as selected only when the user chose it or accepted the suggestion
// (photos.picked_best). When every group has one, "Keep all best photos" moves the other photos
// of the groups to Backup > Similar, after one confirmation. Nothing else here moves a file.

const PAGE = { groups: 30, best: 120 }; // groups / photos drawn at a time

export function useSimilar(clientId, refresh) {
  const [changed, setChanged] = useState(0);
  const state = useApi(`/api/similar?client=${clientId}`, `${refresh}-${changed}`);
  return { state, reload: () => setChanged((n) => n + 1) };
}

const byTime = (a, b) => String(a.taken_at ?? '9').localeCompare(String(b.taken_at ?? '9')) || a.id - b.id;
// the best photos of a group: the selected ones, else the app's suggestion (one or more)
const bestOf = (g) => {
  const best = g.members.filter((m) => m.best);
  return best.length ? best : g.members.slice(0, 1);
};
const selected = (g) => g.members.some((m) => m.picked_best);

// the best photos of every similar group, plus every photo with nothing similar
export const bestPhotos = ({ groups, singles }) => [...groups.flatMap(bestOf), ...singles].sort(byTime);

// What "Keep all best photos" does (same rule as keepPlan() in web/server.js): the best photos
// stay, every other photo of the groups moves. So: photos in groups - best photos = photos to move.
export function keepPlan(groups) {
  const keep = groups.flatMap(bestOf);
  const move = groups.flatMap((g) => g.members.filter((m) => !m.best));
  return { keep, move };
}

export function SimilarTab({ clientId, data, tabs, onChanged, onMovedToBackup }) {
  const [view, setView] = useState('groups');
  const [count, setCount] = useState(PAGE.groups);
  const [open, setOpen] = useState(null); // { photos, index }
  const [busy, setBusy] = useState(false);
  const [onlyBest, setOnlyBest] = useState(false); // "Select all best photos": the others are hidden
  const [ask, setAsk] = useState(null); // the confirm box: the server's plan (numbers, missing files, people)
  const [result, setResult] = useState(null); // what the last move did
  // the groups as shown; a choice changes them here at once (counts too), the reload only confirms it
  const [groups, setGroups] = useState(data.groups);
  useEffect(() => setGroups(data.groups), [data.groups]);

  const { singles, ungrouped, people = {} } = data;
  const best = bestPhotos({ groups, singles });
  const inGroups = groups.reduce((n, g) => n + g.members.length, 0);
  const picked = groups.reduce((n, g) => n + g.members.filter((m) => m.picked_best).length, 0);
  const left = groups.filter((g) => !selected(g)).length;
  const plan = keepPlan(groups);
  // "No photo left": the people whose every photo would go to the backup (from the confirm box)
  const lost = ask?.lostPeople || [];
  const list = view === 'groups' ? groups : view === 'lost' ? lost : best;
  const shown = list.slice(0, count);
  const show = (next) => { setView(next); setCount(PAGE[next] || 50); };
  const nameOf = (c) => people[c] || `Person ${c}`;

  // "Make best" / "Also best" / "Not best" / "Accept" / "Use score instead": badges change in place
  const choose = async (group, body) => {
    const before = groups;
    setGroups((gs) => gs.map((g) => {
      if (g.group_id !== group.group_id) return g;
      if (body.auto) return { ...g, members: g.members.map((m) => ({ ...m, picked_best: false })) };
      const now = new Set(bestOf(g).map((m) => m.id));
      if (body.also === true) now.add(body.id);
      else if (body.also === false) { if (now.size > 1) now.delete(body.id); } else { now.clear(); now.add(body.id); }
      return { ...g, members: g.members.map((m) => ({ ...m, best: now.has(m.id), picked_best: now.has(m.id) })) };
    }));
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

  // accept the app's suggestion in every group that has no choice yet, then show only the best
  const selectAllBest = async () => {
    const before = groups;
    setGroups((gs) => gs.map((g) => (selected(g) ? g
      : { ...g, members: g.members.map((m) => ({ ...m, picked_best: m.best })) })));
    setOnlyBest(true);
    setBusy(true);
    try {
      await api('/api/similar/accept', { method: 'POST', body: { client: Number(clientId) } });
      onChanged();
    } catch (e) {
      setGroups(before);
      setOnlyBest(false);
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

  // step 1: ask the server what would happen (numbers, files it cannot reach, people left with no photo)
  const keepAllBest = async () => {
    if (left || !plan.move.length) return;
    setBusy(true);
    try {
      const p = await api(`/api/similar/plan?client=${clientId}`);
      if (p.move !== plan.move.length) onChanged(); // the page was out of date; the box shows the server's numbers
      setAsk(p);
    } catch (e) {
      alert(e.message);
    } finally {
      setBusy(false);
    }
  };

  // step 2, after the confirm box: the only action here that moves files
  const moveNow = async () => {
    const count = ask.move;
    setBusy(true);
    try {
      const r = await api('/api/similar/backup', { method: 'POST', body: { client: Number(clientId), count, confirm: true } });
      setResult(r);
      setAsk(null);
      setOnlyBest(false);
      if (view === 'lost') show('groups');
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
      <div className="similar-sticky">
      {tabs}
      <div className="similar-stats">
        <div className="sstat" title="Every photo of this client"><span>Total photos</span><b>{fmtNum(inGroups + singles.length)}</b></div>
        <div className="sstat"><span>Groups</span><b>{fmtNum(groups.length)}</b></div>
        <div className="sstat" title="Photos in similar groups"><span>In groups</span><b>{fmtNum(inGroups)}</b></div>
        <div className="sstat" title="Best photos you chose or accepted"><span>Best selected</span><b>{fmtNum(picked)}</b>
          {left > 0 && <em>{plural(left, 'group')} left</em>}</div>
        <span className="grow" />
        <div className="similar-keep">
          <button className="btn primary" disabled={busy || left > 0 || !plan.move.length} onClick={keepAllBest}
            title={left ? 'Select a best photo in every group first' : 'Move the other photos of the groups to Backup > Similar'}>
            <Icon name="check" size={16} /> Keep all best photos
          </button>
          <span className="muted small keep-note">
            {left > 0 ? `Select a best photo in ${plural(left, 'more group')} first`
              : plan.move.length
                ? `${fmtNum(inGroups)} in groups − ${fmtNum(plan.keep.length)} best = ${fmtNum(plan.move.length)} to move`
                : 'Nothing left to move'}
          </span>
        </div>
      </div>

      <div className="review-bar">
        <div className="seg">
          {[['groups', 'Similar groups', groups.length], ['best', 'Best photos', best.length],
            ...(view === 'lost' ? [['lost', 'No photo left', lost.length]] : [])].map(([key, label, n]) => (
            <button key={key} className={view === key ? 'on' : ''} aria-pressed={view === key} onClick={() => show(key)}>
              {label} <span className="count">{fmtNum(n)}</span>
            </button>
          ))}
        </div>
        <span className="muted small view-hint">
          {view === 'groups' ? 'Photos taken within a few seconds that look alike'
            : view === 'lost' ? 'People whose every photo would move to Backup > Similar'
              : 'The best of each group, and photos with nothing similar'}
        </span>
        <span className="grow" />
        {view === 'lost' && ask && <button className="btn primary" onClick={() => show('groups')}>Back to the question</button>}
        {view === 'groups' && groups.length > 0 && (onlyBest
          ? <button className="btn" onClick={() => setOnlyBest(false)}>Show all</button>
          : <button className="btn" disabled={busy} onClick={selectAllBest}><Icon name="check" size={16} /> Select all best photos</button>)}
      </div>

      {onlyBest && view === 'groups' && (
        <div className="move-bar">
          <div className="move-bar-top">
            <strong>{plural(plan.keep.length, 'best photo')} selected</strong>
            <span className="muted small">{plural(inGroups - plan.keep.length, 'other photo')} hidden</span>
            <button className="btn" disabled={busy} onClick={addToGroup}><Icon name="plus" size={16} /> Add to Best Photos group</button>
            <span className="grow" />
            <button className="btn ghost" onClick={() => setOnlyBest(false)}>Show all</button>
          </div>
        </div>
      )}
      </div>

      {!shown.length && (
        <div className="empty-state">
          <div className="ok-dot"><Icon name="check" size={22} /></div>
          <b>{view === 'groups' ? 'No similar photos found' : 'No photos yet'}</b>
        </div>
      )}

      {view === 'lost' && shown.length > 0 && (
        <div className="events">
          {shown.map((person) => (
            <section key={person.cluster} className="event-row">
              <div className="event-head">
                <FaceCrop photoId={person.photos[0].id} bbox={person.photos[0].bbox} size={40} title={person.name} />
                <b>{person.name}</b>
                <span className="muted">{person.photos.length === 1 ? 'Their only photo would move' : `All ${person.photos.length} of their photos would move`}</span>
              </div>
              <div className="review-grid">
                {person.photos.map((ph, i) => (
                  <figure key={`${ph.id}-${i}`} className="review-card">
                    <Thumb id={ph.id} onClick={() => setOpen({ photos: person.photos, index: i })} />
                  </figure>
                ))}
              </div>
            </section>
          ))}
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
      {ask && view !== 'lost' && (
        <KeepDialog plan={ask} busy={busy} onCancel={() => setAsk(null)} onMove={moveNow}
          onViewLost={() => { show('lost'); }} />
      )}
      {result && <MovedDialog result={result} onClose={() => setResult(null)} />}
      {open && (
        <Lightbox photos={open.photos} index={open.index} onIndex={(index) => setOpen((o) => ({ ...o, index }))} onClose={() => setOpen(null)} />
      )}
    </>
  );
}

function SimilarGroup({ members, onlyBest, busy, onChoose, onOpen }) {
  const bests = members.filter((m) => m.best);
  const chosen = members.filter((m) => m.picked_best).length;
  return (
    <section className={`event-row ${chosen ? '' : 'similar-open'}`}>
      <div className="event-head">
        <b>{plural(members.length, 'photo')}</b>
        {members[0].taken_at && <span className="muted">{fmtDate(members[0].taken_at)}</span>}
        {chosen
          ? <span className="badge green">{plural(chosen, 'best photo')} selected</span>
          : <span className="badge amber">No best photo selected</span>}
        {chosen > 0 && (
          <button className="btn small-btn" disabled={busy} title="Forget your choices; the app suggests the photo with the highest score again"
            onClick={() => onChoose({ id: (bests[0] || members[0]).id, auto: true })}>Use score instead</button>
        )}
      </div>
      <div className="review-grid">
        {members.map((p, i) => ((onlyBest && !p.best) ? null : (
          <figure key={p.id} className={`review-card ${p.best ? 'picked' : ''} ${p.best && !p.picked_best ? 'suggested' : ''}`}>
            <Thumb id={p.id} name={p.name} onClick={() => onOpen(i)} />
            <figcaption>
              <span className="muted small" title="Sharpness 60, open eyes 25, exposure 15">
                {p.best_score === null ? 'No score' : `Score ${Math.round(p.best_score)}`}
              </span>
              {p.best && p.picked_best && (
                <span className="best-actions">
                  <span className="badge green">Best photo</span>
                  {bests.length > 1 && (
                    <button className="btn small-btn" disabled={busy} title="No longer one of the best photos"
                      onClick={() => onChoose({ id: p.id, also: false })}>Not best</button>
                  )}
                </span>
              )}
              {p.best && !p.picked_best && (
                <span className="best-actions">
                  <span className="badge amber" title="The app suggests this one (highest score). It counts as selected once you accept it.">Suggested</span>
                  <button className="btn small-btn" disabled={busy} onClick={() => onChoose({ id: p.id })}>Accept</button>
                </span>
              )}
              {!p.best && (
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

// a list of files with the reason each one cannot move: name, reason, and the full path on its own line
function FileList({ files }) {
  return (
    <ul className="file-reasons">
      {files.map((f) => (
        <li key={f.id}>
          <span className="file-name">{f.name || '(no name)'}</span> <span className="file-why">— {f.reason}</span>
          <span className="file-path">{f.path || '(no path recorded)'}</span>
        </li>
      ))}
    </ul>
  );
}

// reasons repeat (a whole drive missing): count them, e.g. "drive D: is not connected: 956 photos"
const reasonCounts = (files) => Object.entries(files.reduce((o, f) => ({ ...o, [f.reason]: (o[f.reason] || 0) + 1 }), {}));

// the one question before files move: the numbers, people left with no photo, files that cannot move
function KeepDialog({ plan, busy, onCancel, onMove, onViewLost }) {
  const people = plan.lostPeople.length;
  const reachable = plan.move - plan.missing.length;
  return (
    <Modal onClose={busy ? null : onCancel} width={600}>
      <div className="modal-head">
        <div>
          <h2>Keep {plural(plan.keep, 'best photo')} and move {plural(plan.move, 'photo')} to Backup &gt; Similar?</h2>
          <p className="muted">{fmtNum(plan.inGroups)} photos in groups − {fmtNum(plan.keep)} best = {fmtNum(plan.move)} to move.
            The files go to the client's Backup\Similar folder, never deleted; Restore on the Backup tab puts each one back.</p>
        </div>
      </div>
      {people > 0 ? (
        <div className="notice keep-warn">
          <b>{plural(people, 'person', 'people')} will have no photo left</b> in this client: every photo of {people === 1 ? 'this person' : 'them'} is among the ones that move.
          <div><button className="btn small-btn" onClick={onViewLost}>View these photos first</button></div>
        </div>
      ) : <p className="muted">Everyone in these photos still has at least one photo left.</p>}
      {plan.missing.length > 0 && (
        <div className="notice keep-warn">
          <b>{plural(plan.missing.length, 'file')} cannot be moved now</b> and will stay in place:
          <ul className="file-reasons">{reasonCounts(plan.missing).map(([r, n]) => <li key={r}>{r}: {plural(n, 'photo')}</li>)}</ul>
          <details><summary className="small">Show the files</summary><FileList files={plan.missing} /></details>
          {reachable > 0 ? <span className="small">{plural(reachable, 'photo')} can be moved now.</span>
            : <span className="small">None of them can be moved now. Connect the drive and try again.</span>}
        </div>
      )}
      <div className="modal-actions">
        <button className="btn" disabled={busy} onClick={onCancel}>Cancel</button>
        <button className="btn primary" disabled={busy || reachable <= 0} onClick={onMove}>
          {busy ? 'Moving…' : `Move ${plural(reachable, 'photo')}`}
        </button>
      </div>
    </Modal>
  );
}

// after the move: what moved, what did not and why, and the Backup > Similar count
function MovedDialog({ result, onClose }) {
  return (
    <Modal onClose={onClose} width={600}>
      <div className="modal-head">
        <div>
          <h2>{plural(result.moved, 'photo')} moved to Backup &gt; Similar</h2>
          <p className="muted">Planned {fmtNum(result.planned)} · moved {fmtNum(result.moved)} · not moved {fmtNum(result.skipped.length)} · Backup &gt; Similar now holds {fmtNum(result.backup)}</p>
        </div>
      </div>
      {result.skipped.length > 0 && (
        <div className="notice keep-warn">
          <b>{plural(result.skipped.length, 'file')} could not be moved</b> and {result.skipped.length === 1 ? 'is' : 'are'} still in place:
          <FileList files={result.skipped} />
        </div>
      )}
      <div className="modal-actions"><button className="btn primary" onClick={onClose}>OK</button></div>
    </Modal>
  );
}
