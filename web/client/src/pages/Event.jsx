import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, fmtDate, fmtNum, labelText, labelTone, plural, useApi } from '../api.js';
import Icon from '../components/Icon.jsx';
import Loader from '../components/Loader.jsx';
import { PagedPhotos } from '../components/PhotoGrid.jsx';

import { blurParam, useThresholds } from './Review.jsx';

const SUGGESTED = ['wedding', 'mehendi', 'haldi', 'biday', 'birthday', 'party', 'festival', 'beach', 'mountains', 'nature', 'city', 'monument', 'family', 'kids', 'pets', 'portrait', 'group', 'food', 'old photos', 'other'];

export default function EventPage() {
  const { id } = useParams();
  const [limits] = useThresholds();
  const blur = blurParam(limits); // blurry photos are only in the client's Blurry tab
  const event = useApi(`/api/events/${id}?blur=${blur}`);
  const [draft, setDraft] = useState(null);

  const save = async (label) => {
    setDraft(null);
    try {
      await api(`/api/events/${id}`, { method: 'PATCH', body: { label } }); // a name another folder has: error
      event.reload();
    } catch (err) {
      alert(err.message);
    }
  };

  return (
    <Loader state={event}>
      {(e) => (
        <>
          <div className="crumbs">
            <Link to="/">Clients</Link> › <Link to={`/client/${e.client_id}`}>{e.client_name}</Link> › {labelText(e.label)}
          </div>
          <div className="page-head">
            <div>
              <h1 className="event-title">
                <span className={`chip big tone-${labelTone(e.label)}`}>{labelText(e.label)}</span>
                <button className="icon-btn subtle" title="Change label" onClick={() => setDraft(e.label || '')}><Icon name="edit" size={17} /></button>
              </h1>
              <p className="sub">{plural(e.photos, 'photo')} · {e.started_at ? `${fmtDate(e.started_at)} to ${fmtDate(e.ended_at)}` : 'No date (grouped by what the photos show)'}
                {e.hidden > 0 && <> · <Link to={`/client/${e.client_id}?tab=blurry`}><u>{fmtNum(e.hidden)} blurry not shown</u></Link></>}
              </p>
            </div>
            {e.label && (
              <Link className="btn primary big" to={`/reels?client=${e.client_id}&label=${encodeURIComponent(e.label)}`}>
                <Icon name="film" size={17} /> Make reel
              </Link>
            )}
          </div>
          {draft !== null && (
            <form className="label-editor" onSubmit={(ev) => { ev.preventDefault(); save(draft); }}>
              <div className="chips">
                {SUGGESTED.map((l) => <button type="button" key={l} className={`chip ${l === e.label ? 'on' : ''}`} onClick={() => save(l)}>{labelText(l)}</button>)}
              </div>
              <input autoFocus type="text" value={draft} placeholder="Or type a label" onChange={(ev) => setDraft(ev.target.value)} />
              <button className="btn primary">Save</button>
              <button type="button" className="btn ghost" onClick={() => setDraft(null)}>Cancel</button>
            </form>
          )}
          <PagedPhotos query={{ event: id, blur }} />
        </>
      )}
    </Loader>
  );
}

// photos of a client with no date (so no event)
export function UndatedPage() {
  const { id } = useParams();
  const [limits] = useThresholds();
  const client = useApi(`/api/clients/${id}`);
  return (
    <Loader state={client}>
      {(c) => (
        <>
          <div className="crumbs"><Link to="/">Clients</Link> › <Link to={`/client/${c.id}`}>{c.name}</Link> › No date</div>
          <div className="page-head">
            <div>
              <h1>No date</h1>
              <p className="sub">These photos have no date in their details, so they could not be put into an event. Open one to give it a label.</p>
            </div>
          </div>
          <PagedPhotos query={{ client: id, event: 'none', blur: blurParam(limits) }} />
        </>
      )}
    </Loader>
  );
}
