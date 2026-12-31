import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, deleteClient, fmtBytes, fmtDay, fmtNum, folderMain, labelText, labelTone, plural, previewUrl, useApi } from '../api.js';
import Icon from '../components/Icon.jsx';
import Loader from '../components/Loader.jsx';
import MergeSuggestions from '../components/MergeSuggestions.jsx';
import PeopleGrid, { PeopleSearch } from '../components/PeopleGrid.jsx';
import { Lightbox, Thumb } from '../components/PhotoGrid.jsx';
import { useJob } from '../jobs.jsx';
import { AlbumsTab } from './Albums.jsx';
import { blurParam, ReviewTab, UncheckedNotice, useReview } from './Review.jsx';
import { BackupTab } from './Backup.jsx';
import { checkCount, FolderCheckTab } from './FolderCheck.jsx';
import { SimilarTab, useSimilar } from './Similar.jsx';

export default function ClientPage() {
  const { id } = useParams();
  const [params, setParams] = useSearchParams();
  const tab = params.get('tab') || 'events';
  const { job, finished, openExport } = useJob();
  const [changed, setChanged] = useState(0);
  const [collecting, setCollecting] = useState(false);
  const [collected, setCollected] = useState(0);
  const review = useReview(id, finished); // blur scores, for the Blurry tab and its count
  const similar = useSimilar(id, finished); // burst groups, for the Similar tab and its count
  // events leave out what is in the Blurry tab; wait until the slider stops before asking again
  const wanted = blurParam(review.limits);
  const [blur, setBlur] = useState(wanted);
  useEffect(() => {
    const timer = setTimeout(() => setBlur(wanted), 300);
    return () => clearTimeout(timer);
  }, [wanted]);
  const client = useApi(`/api/clients/${id}?blur=${blur}`, `${finished}-${changed}-${collected}`);
  const navigate = useNavigate();
  const reload = () => setChanged((n) => n + 1);

  const exportFolder = async () => {
    try {
      await api(`/api/clients/${id}/export`, { method: 'POST' });
      openExport();
    } catch (e) {
      alert(e.message);
    }
  };

  // Best Photos group: uses the same limits as the Blurry and Review sliders
  const collectBest = async () => {
    setCollecting(true);
    try {
      const { face, photo, eyes } = review.limits;
      await api(`/api/clients/${id}/best-group/collect`, { method: 'POST', body: { face, photo, eyes } });
      setCollected((n) => n + 1);
      setParams({ tab: 'albums' }, { replace: true });
    } catch (e) {
      alert(e.message);
    } finally {
      setCollecting(false);
    }
  };

  const remove = async (c) => {
    if (await deleteClient(c)) navigate('/');
  };

  const busy = job.running && job.clientId === Number(id);

  return (
    <Loader state={client}>
      {(c) => {
        const imported = c.photos + c.backups + c.review_backups + c.similar_backups;
        const tabs = [
          ['events', 'Events', c.events.length],
          ['check', 'Check folders', checkCount(c)],
          ['people', 'People', c.people],
          ['duplicates', 'Duplicates', c.dup_groups],
          ['similar', 'Similar', similar.state.data?.groups.length],
          ['blurry', 'Blurry', review.lists?.blurry.found.length],
          ['albums', 'Albums', c.albums],
          ['backup', 'Backup', c.similar_backups + c.backups + c.review_backups],
        ];
        const tabsBar = (
          <div className="tabs" role="tablist">
            {tabs.map(([key, label, n]) => (
              <button key={key} role="tab" aria-selected={tab === key} className={tab === key ? 'on' : ''}
                onClick={() => setParams(key === 'events' ? {} : { tab: key }, { replace: true })}>
                {label} <span className="count">{fmtNum(n)}</span>
              </button>
            ))}
          </div>
        );
        return (
          <>
            <div className="crumbs"><Link to="/">Clients</Link> › {c.name}</div>
            <div className="page-head">
              <div>
                <h1>{c.name}</h1>
                <p className="sub">
                  {fmtNum(imported)} photos imported, {fmtNum(c.photos)} kept, {plural(c.backups, 'duplicate')} in backup
                  {c.review_backups > 0 && `, ${fmtNum(c.review_backups)} moved from Review`}
                  {c.similar_backups > 0 && `, ${fmtNum(c.similar_backups)} in Backup › Similar`}
                </p>
              </div>
              <div className="head-actions">
                <button className="btn danger big" disabled={busy} title="Delete this client (original photos are kept)" onClick={() => remove(c)}><Icon name="trash" size={17} /> Delete</button>
                {!c.best_group && (
                  <button className="btn big" disabled={busy || collecting} onClick={collectBest}
                    title="The best photo of each similar group, plus sharp single photos with open eyes">Create Best Photos group</button>
                )}
                <button className="btn green big" disabled={job.running} onClick={exportFolder}
                  title={job.running ? `Wait for "${job.title}" to finish` : `Update ${c.clientPath || 'the client folder'}`}>
                  <Icon name="download" size={17} /> Update client folder
                </button>
              </div>
            </div>

            {busy && job.kind === 'import' && (
              <div className="notice">Still sorting this client ({job.percent}%, {job.steps[job.stepIndex]?.label.toLowerCase()}). This page updates when it is done.</div>
            )}

            {/* on the Similar tab the tabs are drawn inside its fixed (sticky) top area */}
            {(tab !== 'similar' || !similar.state.data) && tabsBar}

            {tab === 'events' && review.lists?.blurry.found.length > 0 && (
              <div className="notice">
                {plural(review.lists.blurry.found.length, 'blurry photo')} not shown here. <Link to="?tab=blurry" replace><u>Open the Blurry tab</u></Link>
              </div>
            )}
            {tab === 'events' && <EventsTab client={c} onChanged={reload} />}
            {tab === 'check' && <FolderCheckTab key={id} client={c} onChanged={reload} />}
            {tab === 'people' && <PeopleTab clientId={c.id} refresh={finished} />}
            {tab === 'duplicates' && <DuplicatesTab clientId={c.id} onChanged={reload} />}
            {tab === 'similar' && (
              <Loader state={similar.state}>
                {(data) => <SimilarTab key={id} clientId={id} data={data} tabs={tabsBar} onChanged={similar.reload} onMovedToBackup={reload} />}
              </Loader>
            )}
            {tab === 'backup' && <BackupTab key={id} clientId={c.id} onChanged={() => { reload(); similar.reload(); }} />}
            {tab === 'albums' && (
              <AlbumsTab key={id} client={c} refresh={`${finished}-${collected}`} onCollect={collectBest} collecting={collecting} onChanged={reload} />
            )}
            {tab === 'blurry' && (
              <Loader state={review.state}>
                {(data) => (
                  <>
                    <UncheckedNotice count={data.unchecked} />
                    <ReviewTab key={id} tab="blurry" lists={review.lists.blurry} limits={review.limits} setLimits={review.setLimits}
                      onChanged={() => { review.reload(); reload(); }} />
                  </>
                )}
              </Loader>
            )}
          </>
        );
      }}
    </Loader>
  );
}

// ---------- events: a row of thumbnails per event ----------

function EventsTab({ client, onChanged }) {
  const [open, setOpen] = useState(null); // { photos, index }
  const rows = [
    ...client.events.map((e) => ({ ...e, to: `/event/${e.id}` })),
    ...(client.noEvent.photos ? [{ id: 'none', label: null, noDate: true, photos: client.noEvent.photos, samples: client.noEvent.samples, to: `/client/${client.id}/undated` }] : []),
  ];
  const sameLabel = (label) => client.events.filter((e) => e.label === label).length > 1;
  // two-level folders together under their main folder (marriage › wedding, marriage › biday, ...)
  const groups = [];
  const at = {};
  for (const r of rows) {
    const main = r.noDate ? '' : folderMain(r.label) || '';
    if (!(main in at)) { at[main] = groups.length; groups.push({ main, rows: [] }); }
    groups[at[main]].rows.push(r);
  }

  if (!rows.length) return <div className="empty">No photos yet.</div>;
  return (
    <div className="events">
      {groups.map((g) => [
        g.main && (
          <h3 key={`main-${g.main}`} className="folder-main">
            <span className={`chip tone-${labelTone(g.main)}`}>{labelText(g.main)}</span>
            <span className="muted">{plural(g.rows.reduce((n, r) => n + r.photos, 0), 'photo')} in {plural(g.rows.length, 'folder')}</span>
          </h3>
        ),
        ...g.rows.map((e) => {
        const photos = e.samples.map((pid) => ({ id: pid }));
        const more = e.photos - e.samples.length;
        return (
          <section key={e.id} className={`event-row ${g.main ? 'in-main' : ''}`}>
            <div className="event-head">
              <span className={`chip tone-${e.noDate ? 'grey' : labelTone(e.label)}`}>{e.noDate ? 'No date' : labelText(g.main ? e.label.slice(g.main.length + 1) : e.label)}</span>
              <span className="muted">{plural(e.photos, 'photo')}{!e.noDate && e.started_at && (sameLabel(e.label) || !e.label) ? ` · ${fmtDay(e.started_at)}` : ''}</span>
              <Link className="open-link" to={e.to}>Open <Icon name="chevron" size={14} /></Link>
            </div>
            <div className="event-strip">
              {e.samples.map((pid, i) => <Thumb key={pid} id={pid} onClick={() => setOpen({ photos, index: i })} />)}
              {more > 0 && <Link className="thumb more" to={e.to}>+{fmtNum(more)}</Link>}
            </div>
          </section>
        );
      }),
      ])}
      {open && (
        <Lightbox photos={open.photos} index={open.index} onIndex={(index) => setOpen((o) => ({ ...o, index }))}
          onClose={() => setOpen(null)} onChanged={onChanged} />
      )}
    </div>
  );
}

// ---------- people ----------

function PeopleTab({ clientId, refresh }) {
  const [q, setQ] = useState('');
  const people = useApi(`/api/people?client=${clientId}&q=${encodeURIComponent(q)}`, refresh);
  const { reload } = people;
  // guests give names while this page is open: look again when you come back to it, and now and then
  useEffect(() => {
    const again = () => { if (!document.hidden) reload(); };
    window.addEventListener('focus', again);
    const timer = setInterval(again, 30000);
    return () => { window.removeEventListener('focus', again); clearInterval(timer); };
  }, [reload]);
  return (
    <>
      <PeopleSearch onSearch={setQ} />
      <MergeSuggestions clientId={clientId} refresh={refresh} onChanged={reload} />
      <Loader state={people}>
        {(list) => <PeopleGrid people={list} empty={q ? `Nobody found for “${q}”.` : "No faces found in this client's photos."} />}
      </Loader>
    </>
  );
}

// ---------- duplicates: review one group at a time ----------

// Each group: the ticked photos are kept, the others go to backup (the largest is ticked at first).
// With more than one group, groups can also be ticked and confirmed together.
async function resolveGroup(groupId, keep) {
  const r = await api(`/api/duplicates/${groupId}/resolve`, { method: 'POST', body: { keep } });
  if (r.error) throw new Error(r.error);
}

function DuplicatesTab({ clientId, onChanged }) {
  const groups = useApi(`/api/duplicates?client=${clientId}`);
  const [done, setDone] = useState({}); // group_id -> 'leaving' | 'gone'
  const [keeps, setKeeps] = useState({}); // group_id -> ids of the ticked photos (unset: the largest)
  const [picked, setPicked] = useState(() => new Set()); // ticked groups
  const [busy, setBusy] = useState(false);

  return (
    <Loader state={groups}>
      {(list) => {
        const left = list.filter((g) => done[g.group_id] !== 'gone');
        const keepOf = (g) => keeps[g.group_id] ?? [g.members[0].id];
        const finish = (g, reload = true) => {
          setDone((d) => ({ ...d, [g.group_id]: 'leaving' }));
          setTimeout(() => setDone((d) => ({ ...d, [g.group_id]: 'gone' })), 350);
          setPicked((s) => { const n = new Set(s); n.delete(g.group_id); return n; });
          if (reload) onChanged();
        };
        const chosen = left.filter((g) => picked.has(g.group_id) && done[g.group_id] !== 'leaving');
        const allPicked = left.length > 0 && left.every((g) => picked.has(g.group_id));
        const togglePick = (g) => setPicked((s) => {
          const n = new Set(s);
          if (n.has(g.group_id)) n.delete(g.group_id); else n.add(g.group_id);
          return n;
        });
        const bulk = async (keepAll) => {
          const label = keepAll ? 'keep every photo in' : 'confirm';
          if (!window.confirm(`${label[0].toUpperCase()}${label.slice(1)} ${plural(chosen.length, 'group')}?`)) return;
          setBusy(true);
          const errors = [];
          for (const g of chosen) {
            try {
              await resolveGroup(g.group_id, keepAll ? 'all' : keepOf(g));
              finish(g, false);
            } catch (e) {
              errors.push(e.message);
            }
          }
          setBusy(false);
          onChanged();
          if (errors.length) alert(errors.join('\n'));
        };
        if (!left.length) {
          return (
            <div className="empty-state">
              <div className="ok-dot"><Icon name="check" size={22} /></div>
              <b>{list.length ? 'All duplicates reviewed' : 'No duplicates found'}</b>
              <span className="muted">Moved files are in the client's Backup\Duplicate folder, never deleted.</span>
            </div>
          );
        }
        return (
          <>
            {left.length > 1 && (
              <div className="dup-bulk">
                <button className={`dup-check ${allPicked ? 'on' : ''}`} disabled={busy}
                  onClick={() => setPicked(allPicked ? new Set() : new Set(left.map((g) => g.group_id)))}>
                  <span className="dup-box">{allPicked && <Icon name="check" size={14} />}</span>
                  Select all groups ({left.length})
                </button>
                <span className="muted small">{chosen.length ? `${plural(chosen.length, 'group')} selected` : 'Tick groups to confirm them together'}</span>
                <span className="grow" />
                <button className="btn" disabled={busy || !chosen.length} onClick={() => bulk(true)}>Keep all photos in selected</button>
                <button className="btn primary" disabled={busy || !chosen.length || chosen.some((g) => !keepOf(g).length)}
                  onClick={() => bulk(false)}>{busy ? 'Working…' : `Confirm selected (${chosen.length})`}</button>
              </div>
            )}
            <div className="dups">
              {list.map((g, i) => done[g.group_id] !== 'gone' && (
                <DuplicateGroup key={g.group_id} group={g} n={i + 1} of={list.length} leaving={done[g.group_id] === 'leaving'}
                  active={g.group_id === left[0].group_id} keep={keepOf(g)} disabled={busy}
                  onKeep={(ids) => setKeeps((k) => ({ ...k, [g.group_id]: ids }))}
                  picked={left.length > 1 ? picked.has(g.group_id) : null} onPick={() => togglePick(g)}
                  onDone={() => finish(g)} />
              ))}
            </div>
          </>
        );
      }}
    </Loader>
  );
}

function describe(group, keep) {
  const kept = keep.length === 1 && keep[0] === group.members[0].id ? 'The larger file is kept.'
    : keep.length === group.members.length ? 'All photos are kept.'
    : !keep.length ? 'Tick at least one photo to keep.'
    : `${plural(keep.length, 'ticked photo')} kept, the others go to backup.`;
  if (group.exact) return `Exact copy of the same file. ${kept}`;
  const s = group.seconds_apart;
  const when = s === null ? '' : s === 0 ? ', taken in the same second' : `, taken ${s < 10 ? s.toFixed(1).replace(/\.0$/, '') : Math.round(s)} second${s === 1 ? '' : 's'} apart`;
  return `Almost the same photo${when}. ${kept}`;
}

// picked: null when there is only one group (no group tick), else whether this group is ticked
function DuplicateGroup({ group, n, of, active, leaving, keep, onKeep, picked, onPick, disabled, onDone }) {
  const [busy, setBusy] = useState(false);
  const [view, setView] = useState(null);
  const allKept = keep.length === group.members.length;
  const toggle = (id) => onKeep(keep.includes(id) ? keep.filter((k) => k !== id) : [...keep, id]);

  const resolve = async (choice) => {
    setBusy(true);
    try {
      await resolveGroup(group.group_id, choice);
      onDone();
    } catch (e) {
      alert(e.message);
      setBusy(false);
    }
  };

  return (
    <div className={`dup-card ${active || picked ? '' : 'later'} ${picked ? 'picked' : ''} ${leaving ? 'leaving' : ''}`}>
      <div className="dup-photos">
        {group.members.map((m, i) => {
          const kept = keep.includes(m.id);
          return (
            <figure key={m.id} className={`dup-photo ${kept ? 'kept' : ''}`}>
              <button className="dup-img" style={{ backgroundImage: `url(${previewUrl(m.id)})` }}
                title={kept ? 'Ticked: kept (click to untick)' : 'Click to tick and keep this one'} onClick={() => toggle(m.id)}
                onDoubleClick={() => setView(i)}>
                <span className={`dup-tick ${kept ? 'on' : ''}`}>{kept && <Icon name="check" size={16} />}</span>
              </button>
              <figcaption>
                <span className="muted">{m.name}, {fmtBytes(m.file_size)}</span>
                <span className={`badge ${kept ? 'green' : 'red'}`}>{kept ? 'Keep' : 'Move to backup'}</span>
              </figcaption>
            </figure>
          );
        })}
      </div>
      <div className="dup-side">
        <div className="dup-title">
          {picked !== null && (
            <button className={`dup-check ${picked ? 'on' : ''}`} disabled={disabled} onClick={onPick} title="Tick this group to confirm it with the others">
              <span className="dup-box">{picked && <Icon name="check" size={14} />}</span>
            </button>
          )}
          Group {n} of {of}
        </div>
        <p className="muted">{describe(group, keep)}</p>
        <button className={`dup-check small ${allKept ? 'on' : ''}`} disabled={busy || disabled}
          onClick={() => onKeep(allKept ? [group.members[0].id] : group.members.map((m) => m.id))}>
          <span className="dup-box">{allKept && <Icon name="check" size={14} />}</span>
          Select all photos ({group.members.length})
        </button>
        <div className="dup-actions">
          <button className="btn" disabled={busy || disabled} onClick={() => resolve('all')}>{group.members.length > 2 ? 'Keep all' : 'Keep both'}</button>
          <button className="btn primary" disabled={busy || disabled || !keep.length} onClick={() => resolve(keep)}>Confirm</button>
        </div>
      </div>
      {view !== null && (
        <Lightbox photos={group.members} index={view} onIndex={setView} onClose={() => setView(null)} />
      )}
    </div>
  );
}
