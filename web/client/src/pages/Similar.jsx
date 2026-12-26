import { useEffect, useState } from 'react';
import { api, fmtDate, fmtNum, plural, useApi } from '../api.js';
import Icon from '../components/Icon.jsx';
import FaceCrop from '../components/FaceCrop.jsx';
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
// stay; a photo that is not best also stays when it shows a person who is on none of the photos
// staying in its group (the one with the highest score); every other photo moves.
export function keepPlan(groups) {
  const keep = [];
  const guarded = new Map(); // photo id -> people it is kept for
  const move = [];
  for (const g of groups) {
    const best = bestOf(g);
    keep.push(...best);
    const seen = new Set(best.flatMap((m) => m.people || []));
    const others = g.members.filter((m) => !best.includes(m))
      .sort((a, b) => (b.best_score ?? -1) - (a.best_score ?? -1) || a.id - b.id);
    for (const m of others) {
      const missing = (m.people || []).filter((c) => !seen.has(c));
      if (missing.length) {
        guarded.set(m.id, missing);
        missing.forEach((c) => seen.add(c));
      } else move.push(m);
    }
  }
  return { keep, guarded, move };
}

export function SimilarTab({ clientId, data, tabs, onChanged, onMovedToBackup }) {
  const [view, setView] = useState('groups');
  const [count, setCount] = useState(PAGE.groups);
  const [open, setOpen] = useState(null); // { photos, index }
  const [busy, setBusy] = useState(false);
  const [onlyBest, setOnlyBest] = useState(false); // "Select all best photos": the others are hidden
  // the groups as shown; a choice changes them here at once (counts too), the reload only confirms it
  const [groups, setGroups] = useState(data.groups);
  useEffect(() => setGroups(data.groups), [data.groups]);

  const { singles, ungrouped, people = {} } = data;
  const best = bestPhotos({ groups, singles });
  const inGroups = groups.reduce((n, g) => n + g.members.length, 0);
  const picked = groups.reduce((n, g) => n + g.members.filter((m) => m.picked_best).length, 0);
  const left = groups.filter((g) => !selected(g)).length;
  const plan = keepPlan(groups);
  // "Kept for a person": the groups with a photo that stays only because of someone's face
  const keptGroups = groups.filter((g) => g.members.some((m) => plan.guarded.has(m.id)));
  const list = view === 'groups' ? groups : view === 'kept' ? keptGroups : best;
  const shown = list.slice(0, count);
  const show = (next) => { setView(next); setCount(PAGE[next]); };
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

  // the only action here that moves files
  const keepAllBest = async () => {
    if (left || !plan.move.length) return;
    const extra = plan.guarded.size
      ? `\n\n${plural(plan.guarded.size, 'other photo')} also ${plan.guarded.size === 1 ? 'stays' : 'stay'}: ${plan.guarded.size === 1 ? 'it is' : 'each is'} the only photo of someone in its group.`
      : '';
    const ok = window.confirm(
      `Keep ${plural(plan.keep.length, 'best photo')} and move ${plural(plan.move.length, 'photo')} to Backup > Similar?${extra}\n\n`
      + 'The files are moved to backup/similar/, never deleted. Each one can be put back with Restore on the Backup tab.',
    );
    if (!ok) return;
    setBusy(true);
    try {
      const r = await api('/api/similar/backup', { method: 'POST', body: { client: Number(clientId), count: plan.move.length, confirm: true } });
      if (r.skipped?.length) {
        alert(`${plural(r.moved, 'photo')} moved to Backup > Similar.\n\n${plural(r.skipped.length, 'photo')} could not be moved and ${r.skipped.length === 1 ? 'is' : 'are'} still in place:\n`
          + `${r.skipped.slice(0, 15).join('\n')}${r.skipped.length > 15 ? `\n… and ${r.skipped.length - 15} more` : ''}`);
      }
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
                ? `Keeps ${fmtNum(plan.keep.length + plan.guarded.size)} (${fmtNum(plan.keep.length)} best + ${fmtNum(plan.guarded.size)} for a person) · moves ${fmtNum(plan.move.length)}`
                : 'Nothing left to move'}
          </span>
        </div>
      </div>

      <div className="review-bar">
        <div className="seg">
          {[['groups', 'Similar groups', groups.length], ['best', 'Best photos', best.length],
            ...(plan.guarded.size ? [['kept', 'Kept for a person', plan.guarded.size]] : [])].map(([key, label, n]) => (
            <button key={key} className={view === key ? 'on' : ''} aria-pressed={view === key} onClick={() => show(key)}>
              {label} <span className="count">{fmtNum(n)}</span>
            </button>
          ))}
        </div>
        <span className="muted small view-hint">
          {view === 'groups' ? 'Photos taken within a few seconds that look alike'
            : view === 'kept' ? 'Not best, but kept: the face shown is on no best photo of its group'
              : 'The best of each group, and photos with nothing similar'}
        </span>
        <span className="grow" />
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

      {(view === 'groups' || view === 'kept') && shown.length > 0 && (
        <div className="events">
          {shown.map((g) => (
            <SimilarGroup key={g.group_id} members={g.members} onlyBest={onlyBest && view === 'groups'} busy={busy}
              guarded={plan.guarded} nameOf={nameOf}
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

function SimilarGroup({ members, onlyBest, busy, guarded, nameOf, onChoose, onOpen }) {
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
        {members.map((p, i) => ((onlyBest && !p.best && !guarded.has(p.id)) ? null : (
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
            {guarded.has(p.id) && (
              <div className="guard-note small" title="Keep all best photos does not move it: this face was not found on any best photo of the group">
                {guarded.get(p.id).map((c) => {
                  const face = (p.faces || []).find((f) => f.c === c);
                  return face ? <FaceCrop key={c} photoId={p.id} bbox={face.b} size={30} title={nameOf(c)} /> : null;
                })}
                <span>Stays: {guarded.get(p.id).map(nameOf).join(', ')} {guarded.get(p.id).length === 1 ? 'is' : 'are'} on no best photo here</span>
              </div>
            )}
          </figure>
        )))}
      </div>
    </section>
  );
}
