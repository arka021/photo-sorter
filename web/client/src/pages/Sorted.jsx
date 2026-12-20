import { Link } from 'react-router-dom';
import { api, fmtNum, useApi } from '../api.js';
import Icon from '../components/Icon.jsx';
import Loader from '../components/Loader.jsx';
import { useJob } from '../jobs.jsx';

export default function SortedPage() {
  const { job, finished, openExport } = useJob();
  const sorted = useApi('/api/sorted', finished);

  const exportClient = async (id) => {
    try {
      await api(`/api/clients/${id}/export`, { method: 'POST' });
      openExport();
    } catch (e) {
      alert(e.message);
    }
  };
  const reveal = (id) => api(`/api/clients/${id}/reveal`, { method: 'POST' }).catch((e) => alert(e.message));

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Sorted folders</h1>
          <p className="sub">Ready-to-deliver folders, one per client: a folder per event and per person. They take no extra space (the photos are linked, not copied).</p>
        </div>
      </div>
      <Loader state={sorted}>
        {(list) => (list.length === 0 ? <div className="empty">No clients yet.</div> : (
          <div className="sorted-list">
            {list.map((c) => {
              const events = c.folders.filter((f) => !f.name.startsWith('people\\'));
              const people = c.folders.filter((f) => f.name.startsWith('people\\'));
              return (
                <div key={c.id} className="sorted-card">
                  <div className="sorted-head">
                    <div>
                      <Link className="client-name" to={`/client/${c.id}`}>{c.name}</Link>
                      <div className="muted small mono">{c.path}</div>
                    </div>
                    <div className="head-actions">
                      {c.exported && <button className="btn" onClick={() => reveal(c.id)}><Icon name="external" size={16} /> Open in Explorer</button>}
                      <button className={`btn ${c.exported ? '' : 'green'}`} disabled={job.running} onClick={() => exportClient(c.id)}>
                        <Icon name="download" size={16} /> {c.exported ? 'Rebuild' : 'Export'}
                      </button>
                    </div>
                  </div>
                  {c.exported ? (
                    <div className="tree">
                      {events.map((f) => (
                        <div key={f.name} className="tree-row"><span className="tree-branch">├─</span> <span className="tree-name">{f.name}\</span> {fmtNum(f.files)}</div>
                      ))}
                      {people.length > 0 && (
                        <div className="tree-row"><span className="tree-branch">└─</span> <span className="tree-name">people\</span> {people.length} people</div>
                      )}
                      {people.map((f) => (
                        <div key={f.name} className="tree-row indent"><span className="tree-branch">├─</span> <span className="tree-name">{f.name.slice(7)}\</span> {fmtNum(f.files)}</div>
                      ))}
                    </div>
                  ) : <div className="muted">Not exported yet.</div>}
                </div>
              );
            })}
          </div>
        ))}
      </Loader>
    </>
  );
}
