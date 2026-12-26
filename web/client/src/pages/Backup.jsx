import { useState } from 'react';
import { api, fmtBytes, fmtDate, fmtNum, plural, useApi } from '../api.js';
import Icon from '../components/Icon.jsx';
import Loader from '../components/Loader.jsx';

// Backup tab of a client. Folders inside it:
//   Similar: photos moved by "Move the rest to Backup" on the Similar tab (backup/similar/),
//            shown group by group. Restore puts a photo back where it was: the file goes back to
//            its original place and the photo comes back into the app, in its old group.
// Nothing here deletes a file.

const FOLDERS = [['similar', 'Similar']];

export function BackupTab({ clientId, onChanged }) {
  const [changed, setChanged] = useState(0);
  const state = useApi(`/api/clients/${clientId}/backups`, changed);
  const [folder, setFolder] = useState('similar');
  const [busy, setBusy] = useState(null); // id being restored
  const [gone, setGone] = useState(() => new Set()); // restored: hidden at once, before the reload

  const restore = async (item) => {
    setBusy(item.id);
    try {
      await api(`/api/backups/similar/${item.id}/restore`, { method: 'POST' });
      setGone((s) => new Set(s).add(item.id));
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
        const groups = data.similar
          .map((g) => ({ ...g, items: g.items.filter((it) => !gone.has(it.id)) }))
          .filter((g) => g.items.length);
        const total = groups.reduce((n, g) => n + g.items.length, 0);
        return (
          <>
            <div className="review-bar">
              <div className="seg">
                {FOLDERS.map(([key, label]) => (
                  <button key={key} className={folder === key ? 'on' : ''} aria-pressed={folder === key} onClick={() => setFolder(key)}>
                    <Icon name="folder" size={15} /> {label} <span className="count">{fmtNum(total)}</span>
                  </button>
                ))}
              </div>
              <span className="muted small">Photos that were not the best of their similar group. Nothing here is deleted.</span>
              <span className="grow" />
              <button className="btn" onClick={() => api('/api/backups/similar/reveal', { method: 'POST' }).catch((e) => alert(e.message))}>
                <Icon name="folder" size={16} /> Open backup folder
              </button>
            </div>

            {!groups.length && (
              <div className="empty-state">
                <div className="ok-dot"><Icon name="check" size={22} /></div>
                <b>Backup › Similar is empty</b>
                <span className="muted">On the Similar tab, “Move the rest to Backup” moves the photos that are not the best of their group here.</span>
              </div>
            )}

            <div className="events">
              {groups.map((g) => (
                <section key={g.group_id ?? `single-${g.items[0].id}`} className="event-row">
                  <div className="event-head">
                    <b>{g.group_id === null ? 'Photo' : plural(g.items.length, 'photo')}</b>
                    {g.items[0].taken_at && <span className="muted">{fmtDate(g.items[0].taken_at)}</span>}
                  </div>
                  <div className="review-grid">
                    {g.items.map((it) => (
                      <figure key={it.id} className="review-card">
                        <div className="thumb backup-thumb" title={`${it.original_path}\nNow: ${it.backup_path}`}>
                          <img src={`/api/backups/similar/${it.id}/preview`} alt={it.name} loading="lazy"
                            onError={(e) => { e.currentTarget.style.visibility = 'hidden'; }} />
                        </div>
                        <figcaption>
                          <span className="muted small backup-name" title={it.original_path}>
                            {it.name}{it.companions ? ` + ${it.companions} RAW` : ''} · {fmtBytes(it.file_size)}
                          </span>
                          <button className="btn small-btn" disabled={busy !== null || !it.exists} onClick={() => restore(it)}
                            title={it.exists ? `Back to ${it.original_path}` : 'The file is no longer in backup/similar'}>
                            {busy === it.id ? 'Restoring…' : 'Restore'}
                          </button>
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
