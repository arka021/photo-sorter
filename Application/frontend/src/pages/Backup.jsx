import { useState } from 'react';
import { api, fmtBytes, fmtDate, fmtNum, plural, useApi } from '../api.js';
import Icon from '../components/Icon.jsx';
import Loader from '../components/Loader.jsx';

// Backup tab of a client. Folders inside it:
//   Similar:        photos that were not the best of their similar group (Clients/<client>/Backup/Similar/), group by group
//   Duplicates:     copies moved away on the Duplicates tab (Backup/Duplicate/)
//   Blurry / eyes:  photos moved away on the Review page (Backup/Blur/)
// Restore puts a photo back where it was: the file goes back to its event folder and the photo
// comes back into the app with the same id, faces (same person number and name), folder, ...
// Photos moved before Restore existed for Duplicates / Review have no Restore button.
// Nothing here deletes a file.

const FOLDERS = [
  ['similar', 'Similar', 'Photos that were not the best of their similar group.',
    'On the Similar tab, “Keep all best photos” moves the photos that are not the best of their group here.'],
  ['duplicates', 'Duplicates', 'Copies moved away on the Duplicates tab.',
    'On the Duplicates tab, the copies you do not keep are moved here.'],
  ['review', 'Blurry / eyes', 'Blurry or closed-eye photos moved away on the Review page.',
    'On the Review page, “Move to backup” moves blurry or closed-eye photos here.'],
];

export function BackupTab({ clientId, onChanged }) {
  const [changed, setChanged] = useState(0);
  const state = useApi(`/api/clients/${clientId}/backups`, changed);
  const [folder, setFolder] = useState('similar');
  const [busy, setBusy] = useState(null); // id being restored
  const [gone, setGone] = useState(() => new Set()); // restored: hidden at once, before the reload

  const restore = async (kind, item) => {
    setBusy(`${kind}-${item.id}`);
    try {
      await api(`/api/backups/${kind}/${item.id}/restore`, { method: 'POST' });
      setGone((s) => new Set(s).add(`${kind}-${item.id}`));
      onChanged?.();
      setChanged((n) => n + 1);
    } catch (e) {
      alert(e.message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <Loader state={state}>
      {(data) => {
        const keep = (kind) => (it) => !gone.has(`${kind}-${it.id}`);
        const lists = {
          similar: data.similar.map((g) => ({ ...g, items: g.items.filter(keep('similar')) })).filter((g) => g.items.length),
          // one section per folder for the flat ones
          duplicates: [{ group_id: 'duplicates', items: (data.duplicates || []).filter(keep('duplicates')) }].filter((g) => g.items.length),
          review: [{ group_id: 'review', items: (data.review || []).filter(keep('review')) }].filter((g) => g.items.length),
        };
        const count = (kind) => lists[kind].reduce((n, g) => n + g.items.length, 0);
        const [, label, hint, empty] = FOLDERS.find(([k]) => k === folder);
        const groups = lists[folder];
        return (
          <>
            <div className="review-bar">
              <div className="seg">
                {FOLDERS.map(([key, name]) => (
                  <button key={key} className={folder === key ? 'on' : ''} aria-pressed={folder === key} onClick={() => setFolder(key)}>
                    <Icon name="folder" size={15} /> {name} <span className="count">{fmtNum(count(key))}</span>
                  </button>
                ))}
              </div>
              <span className="muted small">{hint} Nothing here is deleted.</span>
              <span className="grow" />
              <button className="btn" onClick={() => api(`/api/backups/${folder}/reveal`, { method: 'POST', body: { client: clientId } }).catch((e) => alert(e.message))}>
                <Icon name="folder" size={16} /> Open backup folder
              </button>
            </div>

            {!groups.length && (
              <div className="empty-state">
                <div className="ok-dot"><Icon name="check" size={22} /></div>
                <b>Backup › {label} is empty</b>
                <span className="muted">{empty}</span>
              </div>
            )}

            <div className="events">
              {groups.map((g) => (
                <section key={g.group_id ?? `single-${g.items[0].id}`} className="event-row">
                  {folder === 'similar' && (
                    <div className="event-head">
                      <b>{g.group_id === null ? 'Photo' : plural(g.items.length, 'photo')}</b>
                      {g.items[0].taken_at && <span className="muted">{fmtDate(g.items[0].taken_at)}</span>}
                    </div>
                  )}
                  <div className="review-grid">
                    {g.items.map((it) => (
                      <figure key={it.id} className="review-card">
                        <div className="thumb backup-thumb" title={`${it.original_path}\nNow: ${it.backup_path}`}>
                          <img src={`/api/backups/${folder}/${it.id}/preview`} alt={it.name} loading="lazy"
                            onError={(e) => { e.currentTarget.style.visibility = 'hidden'; }} />
                        </div>
                        <figcaption>
                          <span className="muted small backup-name" title={it.original_path}>
                            {it.name}{it.companions ? ` + ${it.companions} RAW` : ''} · {fmtBytes(it.file_size)}
                            {it.reason ? ` · ${it.reason === 'eyes' ? 'closed eyes' : it.reason}` : ''}
                          </span>
                          {it.restorable ? (
                            <button className="btn small-btn" disabled={busy !== null || !it.exists} onClick={() => restore(folder, it)}
                              title={it.exists ? `Back to ${it.original_path}` : 'The file is no longer in the backup folder'}>
                              {busy === `${folder}-${it.id}` ? 'Restoring…' : 'Restore'}
                            </button>
                          ) : (
                            <span className="muted small" title={`Moved before Restore existed here. The file is at ${it.backup_path}`}>No Restore</span>
                          )}
                        </figcaption>
                      </figure>
                    ))}
                  </div>
                </section>
              ))}
            </div>
          </>
        );
      }}
    </Loader>
  );
}
