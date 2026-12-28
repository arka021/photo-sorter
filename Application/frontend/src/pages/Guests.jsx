import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, fmtDate, fmtPhone, personName, plural, useApi } from '../api.js';
import FaceCrop from '../components/FaceCrop.jsx';
import Icon from '../components/Icon.jsx';
import Loader from '../components/Loader.jsx';

// ---------- Guests: who signed up with the QR code, and which person in the photos they are ----------
// Clear matches are linked by the guest app itself; the uncertain ones wait here for you.

const WHY = {
  weak: 'The faces are only somewhat alike.',
  close: 'Two people are about as alike.',
  named: 'You named this person yourself. Your name stays, also when you approve.',
  claimed: 'Another guest is already linked to this person.',
  old: 'Signed up before guests were linked to people. This person is in most of the photos the selfie found; the % is the best of those photos.',
  'other-face': 'This phone number was used before with another face.',
  'rejected-before': 'You rejected or undid a link of this guest before.',
};

export default function GuestsPage() {
  const state = useApi('/api/guests');
  const people = useApi('/api/people');
  const [busy, setBusy] = useState(false);

  const act = async (url, method, question) => {
    if (question && !confirm(question)) return;
    setBusy(true);
    try {
      await api(url, { method });
    } catch (e) {
      alert(e.message);
    } finally {
      setBusy(false);
      state.reload();
      people.reload();
      window.dispatchEvent(new Event('guests-changed')); // the number in the menu
    }
  };
  const decide = (link, action, question) => act(`/api/guest-links/${link.id}/${action}`, 'POST', question);
  const approve = (link, guest) => decide(link, 'approve', link.other_guest
    ? `${link.other_guest} is linked to this person now. Link ${guest.name} instead?` : null);
  const undo = (link, guest) => decide(link, 'undo',
    `Undo the link of ${guest.name}?\n\nA name that came from the guest is removed; a name you typed stays.`);
  const remove = (g) => act(`/api/guests/${g.id}`, 'DELETE',
    `Delete all data of ${g.name}?\n\nName, phone number, matches and links are deleted. A name you typed yourself on a person stays. Photos are not deleted.`);

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Guests</h1>
          <p className="sub">People who scanned the QR code. Phone numbers are only shown here, on this PC.</p>
        </div>
      </div>
      <Loader state={state}>
        {({ guests, links }) => {
          const of = (g, ...status) => links.filter((l) => l.guest_id === g.id && status.includes(l.status));
          const person = (c) => people.data?.find((p) => p.cluster === c) || { cluster: c };
          const waiting = guests.filter((g) => of(g, 'pending').length);
          return (
            <>
              <h2 className="section-title">Pending review <span className="count">{waiting.length}</span></h2>
              {waiting.length === 0 && <div className="empty">Nothing to review.</div>}
              <div className="guest-reviews">
                {waiting.map((g) => (
                  <div key={g.id} className="panel guest-review">
                    <div><b>{g.name}</b> <span className="muted small">{g.event_name} · {WHY[of(g, 'pending')[0].reason]}</span></div>
                    {of(g, 'pending').map((l) => {
                      const p = person(l.cluster);
                      return (
                        <div key={l.id} className="guest-pair">
                          <div className="guest-side">
                            {g.has_face ? <img src={`/api/guests/${g.id}/face?v=${encodeURIComponent(g.updated_at)}`} alt={`Selfie of ${g.name}`} />
                              : <FaceCrop size={130} title="The picture is not kept any more" />}
                            <span>{g.name}</span>
                          </div>
                          <div className="guest-score" title="How alike the faces are">{Math.round(l.similarity * 100)}%</div>
                          <div className="guest-side">
                            <FaceCrop photoId={p.photo_id} bbox={p.bbox} size={130} />
                            <Link to={`/person/${l.cluster}`}><u>{l.person_name || personName(p)}</u></Link>
                          </div>
                          <div className="guest-actions">
                            <button className="btn primary" disabled={busy} onClick={() => approve(l, g)}>Approve</button>
                            <button className="btn" disabled={busy} onClick={() => decide(l, 'reject')}>Reject</button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ))}
              </div>

              <h2 className="section-title">All guests <span className="count">{guests.length}</span></h2>
              {guests.length === 0 ? <div className="empty">No guests yet.</div> : (
                <div className="panel">
                  <table className="guest-table">
                    <thead><tr><th>Name</th><th>Phone</th><th>Event</th><th>Signed up</th><th>Person in the photos</th><th /></tr></thead>
                    <tbody>
                      {guests.map((g) => {
                        const [link] = of(g, 'auto', 'approved');
                        const [no] = of(g, 'rejected');
                        return (
                          <tr key={g.id}>
                            <td><b>{g.name}</b><div className="muted small">{plural(g.photos, 'photo')}{g.offers ? ' · wants offers' : ''}</div></td>
                            <td className="mono">{fmtPhone(g.phone)}</td>
                            <td>{g.event_name}</td>
                            <td className="small">{fmtDate(g.created_at)}</td>
                            <td>
                              {link ? (
                                <>
                                  <span className="badge green">{link.status}</span>
                                  <Link to={`/person/${link.cluster}`}><u>{link.person_name || `Person ${link.cluster}`}</u></Link>{' '}
                                  <button className="btn small-btn" disabled={busy} onClick={() => undo(link, g)}>Undo</button>
                                </>
                              ) : of(g, 'pending').length ? <span className="badge amber">pending</span> : no ? (
                                <>
                                  <span className="badge red">rejected</span>
                                  <Link to={`/person/${no.cluster}`}><u>{no.person_name || `Person ${no.cluster}`}</u></Link>{' '}
                                  <button className="btn small-btn" disabled={busy} onClick={() => approve(no, g)}>Link anyway</button>
                                </>
                              ) : <span className="muted small">{g.has_face ? 'no match yet, tried again with new photos' : 'no match'}</span>}
                            </td>
                            <td><button className="btn danger small-btn" disabled={busy} title="Delete this guest's data" onClick={() => remove(g)}><Icon name="trash" size={14} /></button></td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          );
        }}
      </Loader>
    </>
  );
}
