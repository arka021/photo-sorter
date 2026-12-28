import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, fmtPhone, personName, plural } from '../api.js';
import FaceCrop from './FaceCrop.jsx';

// Cards of people (face groups). Click the name to give it one; the face opens their photos.
export default function PeopleGrid({ people, showClient = false, empty }) {
  if (!people.length) {
    return <div className="empty">{empty || 'No people found yet.'}</div>;
  }
  return (
    <div className="people-grid">
      {people.map((p) => <PersonCard key={`${p.cluster} ${p.name}`} person={p} showClient={showClient} />)}
    </div>
  );
}

// The search box of People. The server searches (/api/people?q=): onSearch gets the text once the
// typing stops for a moment.
export function PeopleSearch({ onSearch }) {
  const [text, setText] = useState('');
  useEffect(() => {
    const t = setTimeout(() => onSearch(text.trim()), 250);
    return () => clearTimeout(t);
  }, [text, onSearch]);
  return (
    <input type="search" className="people-search" value={text} onChange={(e) => setText(e.target.value)}
      placeholder="Name, phone number or Person 12" aria-label="Search people" />
  );
}

export function PersonName({ person, onSaved, className = 'person-name' }) {
  const [name, setName] = useState(person.name || null);
  const [draft, setDraft] = useState(null); // null = not editing

  const save = async () => {
    const next = (draft ?? '').trim() || null;
    setDraft(null);
    if (next === name) return;
    try {
      const r = await api(`/api/people/${person.cluster}`, { method: 'PUT', body: { name: next || '' } });
      setName(r.name);
      onSaved?.(r.name);
    } catch (e) {
      alert(e.message);
    }
  };

  if (draft !== null) {
    return (
      <input
        className={`${className} name-input`}
        autoFocus
        value={draft}
        placeholder={`Person ${person.cluster}`}
        aria-label="Name"
        onChange={(e) => setDraft(e.target.value)}
        onBlur={save}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur();
          if (e.key === 'Escape') setDraft(null);
        }}
      />
    );
  }
  return (
    <button className={`${className} name-btn`} title="Click to name" onClick={() => setDraft(name || '')}>
      {personName({ ...person, name })}
    </button>
  );
}

function PersonCard({ person, showClient }) {
  const [editing, setEditing] = useState(false);
  return (
    <div className={`person-card ${editing ? 'selected' : ''}`} onFocus={() => setEditing(true)} onBlur={() => setEditing(false)}>
      <Link to={`/person/${person.cluster}`} className="person-face" tabIndex={-1}>
        <FaceCrop photoId={person.photo_id} bbox={person.bbox} size={70} />
      </Link>
      <PersonName person={person} />
      {person.guest_phone && <span className="person-phone mono">{fmtPhone(person.guest_phone)}</span>}
      <Link to={`/person/${person.cluster}`} className="person-count">
        {person.guest_name ? 'guest · ' : ''}{plural(person.photos, 'photo')}{showClient && person.client_name ? ` · ${person.client_name}` : ''}
      </Link>
    </div>
  );
}
