import { useEffect, useState } from 'react';
import { Navigate, NavLink, Route, Routes, useLocation } from 'react-router-dom';
import { useApi } from './api.js';
import Icon from './components/Icon.jsx';
import { useJob } from './jobs.jsx';
import ClientsPage from './pages/Clients.jsx';
import ClientPage from './pages/Client.jsx';
import EventPage, { UndatedPage } from './pages/Event.jsx';
import { PersonPage, SearchPage } from './pages/People.jsx';
import SettingsPage from './pages/Settings.jsx';
import ReviewPage from './pages/Review.jsx';
import GuestQRPage from './pages/GuestQR.jsx';
import GuestsPage from './pages/Guests.jsx';
import SortedPage from './pages/Sorted.jsx';
import { THEMES, useTheme } from './theme.js';

const NAV = [
  ['/', 'Clients', 'folder'],
  ['/search', 'Search by face', 'search'],
  ['/review', 'Review', 'eye'],
  ['/sorted', 'Client folders', 'grid'],
  ['/guest-qr', 'Guest QR', 'qr'],
  ['/guests', 'Guests', 'user'],
  ['/settings', 'Settings', 'settings'],
];

// "Clients" stays highlighted inside a client, event or undated page
const isClients = (path) => path === '/' || /^\/(client|event)\//.test(path);

export default function App() {
  const { pathname } = useLocation();
  const { job, openImport } = useJob();
  const health = useApi('/api/health');
  const [guestChange, setGuestChange] = useState(0); // the Guests page tells when something was decided
  const pending = useApi('/api/guests/pending', `${pathname} ${guestChange}`).data?.pending;
  const [theme, setTheme] = useTheme();

  useEffect(() => {
    const changed = () => setGuestChange((n) => n + 1);
    window.addEventListener('guests-changed', changed);
    return () => window.removeEventListener('guests-changed', changed);
  }, []);
  useEffect(() => { document.querySelector('.content')?.scrollTo(0, 0); }, [pathname]);

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand">
          <span className="logo"><span /></span>
          Photo Sorter
        </div>
        <nav>
          {NAV.map(([to, label, icon]) => (
            <NavLink key={to} to={to} end={to === '/'} className={({ isActive }) => (isActive || (to === '/' && isClients(pathname)) ? 'active' : '')}>
              <Icon name={icon} /> {label}
              {to === '/guests' && pending > 0 && <span className="nav-count" title="Waiting for your review">{pending}</span>}
            </NavLink>
          ))}
        </nav>

        {job.running && (
          <button className="side-job" onClick={job.kind === 'import' ? openImport : undefined}>
            <span className="side-job-title">{job.title}</span>
            <div className="bar thin"><div style={{ width: `${job.percent}%` }} /></div>
            <span className="muted small">{job.steps[job.stepIndex]?.label || 'Starting'} · {job.percent}%</span>
          </button>
        )}

        <div className="seg side-theme" title="Theme">
          {THEMES.map(([id, label]) => (
            <button key={id} className={theme === id ? 'on' : ''} onClick={() => setTheme(id)} title={`${label} theme`}>
              <span className={`swatch swatch-${id}`} /> {label}
            </button>
          ))}
        </div>

        <div className={`offline ${health.data && !health.data.db ? 'down' : ''}`}>
          {health.data && !health.data.db ? (
            <>
              <div className="offline-title"><span className="dot" /> Database stopped</div>
              <div>Run “docker compose up -d” in the project folder, then reload.</div>
            </>
          ) : (
            <>
              <div className="offline-title"><span className="dot" /> Offline mode</div>
              <div>Everything stays on this PC</div>
            </>
          )}
        </div>
      </aside>

      <main className="content">
        <div className="page">
          <Routes>
            <Route path="/" element={<ClientsPage />} />
            <Route path="/client/:id" element={<ClientPage />} />
            <Route path="/client/:id/undated" element={<UndatedPage />} />
            <Route path="/event/:id" element={<EventPage />} />
            <Route path="/search" element={<SearchPage />} />
            <Route path="/person/:cluster" element={<PersonPage />} />
            <Route path="/review" element={<ReviewPage />} />
            <Route path="/sorted" element={<SortedPage />} />
            <Route path="/guest-qr" element={<GuestQRPage />} />
            <Route path="/guests" element={<GuestsPage />} />
            <Route path="/settings" element={<SettingsPage />} />
            {/* old addresses */}
            <Route path="/clients" element={<Navigate to="/" replace />} />
            <Route path="/people" element={<Navigate to="/search" replace />} />
            <Route path="/pipeline" element={<Navigate to="/settings" replace />} />
            <Route path="*" element={<div className="empty">Page not found.</div>} />
          </Routes>
        </div>
      </main>
    </div>
  );
}
