import { Link } from 'react-router-dom';
import { deleteClient, fmtNum, plural, previewUrl, useApi } from '../api.js';
import Icon from '../components/Icon.jsx';
import Loader from '../components/Loader.jsx';
import { useJob } from '../jobs.jsx';

function Stat({ label, value }) {
  return (
    <div className="stat">
      <div className="stat-label">{label}</div>
      <div className="stat-value">{fmtNum(value)}</div>
    </div>
  );
}

function Mosaic({ ids }) {
  const tile = (i) => (ids[i]
    ? <div className={`tile t${i}`} style={{ backgroundImage: `url(${previewUrl(ids[i])})` }} />
    : <div className={`tile t${i} blank`} />);
  return <div className="mosaic">{tile(0)}{tile(1)}{tile(2)}</div>;
}

function Badge({ client, job }) {
  if (job.running && job.kind === 'import' && job.clientId === client.id) return <span className="badge purple">Sorting {job.percent}%</span>;
  if (job.running && job.kind === 'export' && job.clientId === client.id) return <span className="badge purple">Exporting</span>;
  if (client.dup_groups) return <span className="badge amber">{plural(client.dup_groups, 'duplicate')} to review</span>;
  if (client.exported) return <span className="badge green">Exported</span>;
  if (client.events) return <span className="badge green">Sorted</span>;
  return <span className="badge grey">Not sorted</span>;
}

export default function ClientsPage() {
  const { job, finished, openImport } = useJob();
  const clients = useApi('/api/clients', finished);
  const stats = useApi('/api/stats', finished);
  const importing = job.running && job.kind === 'import';

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Clients</h1>
          <p className="sub">
            {stats.data ? `${plural(stats.data.clients, 'client')}, ${fmtNum(stats.data.photos)} photos sorted` : ' '}
          </p>
        </div>
        <button className="btn primary big" onClick={openImport}><Icon name="plus" size={17} /> Import folder</button>
      </div>

      <div className="stats">
        <Stat label="Photos sorted" value={stats.data?.photos} />
        <Stat label="Duplicates moved to backup" value={stats.data?.backups} />
        <Stat label="People found" value={stats.data?.people} />
      </div>

      <Loader state={clients}>
        {(list) => (
          <div className="client-grid">
            {importing && !list.some((c) => c.id === job.clientId) && (
              <button className="client-card importing" onClick={openImport}>
                <div className="mosaic"><div className="tile t0 blank" /><div className="tile t1 blank" /><div className="tile t2 blank" /></div>
                <div className="client-meta">
                  <div><div className="client-name">{job.clientName}</div><div className="muted">Reading photos…</div></div>
                  <span className="badge purple">Sorting {job.percent}%</span>
                </div>
              </button>
            )}
            {list.map((c) => {
              const mine = importing && job.clientId === c.id;
              const body = (
                <>
                  <Mosaic ids={c.covers} />
                  <div className="client-meta">
                    <div>
                      <div className="client-name">{c.name}</div>
                      <div className="muted">{plural(c.photos, 'photo')}, {plural(c.events, 'event')}</div>
                    </div>
                    <Badge client={c} job={job} />
                  </div>
                  {mine && <div className="bar thin"><div style={{ width: `${job.percent}%` }} /></div>}
                  {!mine && (
                    <span role="button" tabIndex={0} className="card-delete" title={`Delete ${c.name}`} aria-label={`Delete ${c.name}`}
                      onClick={async (e) => { e.preventDefault(); e.stopPropagation(); if (await deleteClient(c)) clients.reload(); }}
                      onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.click(); }}>
                      <Icon name="trash" size={16} />
                    </span>
                  )}
                </>
              );
              return mine
                ? <button key={c.id} className="client-card" onClick={openImport}>{body}</button>
                : <Link key={c.id} className="client-card" to={`/client/${c.id}`}>{body}</Link>;
            })}
            {!list.length && !importing && (
              <button className="client-card empty-card" onClick={openImport}>
                <Icon name="folder" size={30} />
                <div className="client-name">Import your first client</div>
                <div className="muted">Pick the folder with their photos. Everything else runs on its own.</div>
              </button>
            )}
          </div>
        )}
      </Loader>
    </>
  );
}
