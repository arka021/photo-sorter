import { useCallback, useEffect, useState } from 'react';

export async function api(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `${res.status} ${res.statusText}`);
  return data;
}

// load data for a page: { data, error, loading, reload }.
// Changing `refresh` (e.g. when a job finishes) loads it again without blanking the page.
export function useApi(url, refresh) {
  const [state, setState] = useState({ data: null, error: null, loading: true });
  const load = useCallback(() => {
    let alive = true;
    setState((s) => ({ ...s, loading: true }));
    api(url)
      .then((data) => alive && setState({ data, error: null, loading: false }))
      .catch((error) => alive && setState({ data: null, error, loading: false }));
    return () => { alive = false; };
  }, [url, refresh]);
  useEffect(load, [load]);
  return { ...state, reload: load };
}

export const previewUrl = (id) => `/api/photos/${id}/preview`;
export const workUrl = (id) => `/api/photos/${id}/work`; // 1600 px; photos made before work copies: 404
export const personName = (p) => p?.name || `Person ${p?.cluster ?? p?.person_cluster}`;
// a guest's number as people write it: 98765 43210
export const fmtPhone = (n) => String(n || '').replace(/^(\d{5})(\d{5})$/, '$1 $2');
export const fmtNum = (n) => Number(n || 0).toLocaleString('en-IN');
export const plural = (n, word, many = `${word}s`) => `${fmtNum(n)} ${n === 1 ? word : many}`;
export const fmtBytes = (b) => {
  if (!b) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(u.length - 1, Math.floor(Math.log(b) / Math.log(1024)));
  return `${(b / 1024 ** i).toFixed(i ? 1 : 0)} ${u[i]}`;
};
const toDate = (s) => new Date(String(s).replace(' ', 'T'));
export const fmtDate = (s) => (s
  ? toDate(s).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true })
    .replace(' at ', ', ').replace(/\b(am|pm)\b/, (m) => m.toUpperCase())
  : '—');
export const fmtDay = (s) => (s ? toDate(s).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) : '');

// event labels from classify_events.py, shown as coloured chips
// folder labels are paths of one or two levels: "marriage/wedding 14 dec" -> "Marriage › Wedding 14 dec"
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
export const labelText = (label) => (label ? label.split('/').map(cap).join(' › ') : 'Unlabelled');
// the main folder of a two-level label ("marriage/wedding" -> "marriage"), null for one level
export const folderMain = (label) => (label && label.includes('/') ? label.split('/')[0] : null);
const LABEL_TONES = {
  marriage: 'pink', travel: 'teal', birthday: 'amber', 'stage show': 'purple', festival: 'yellow',
  portrait: 'blue', family: 'green', kids: 'green', food: 'yellow', unsorted: 'grey', other: 'grey',
};
export const labelTone = (label) => {
  if (!label) return 'grey';
  // "marriage/wedding 14 dec" has the colour of "marriage", "biday 14 dec" of "biday"
  const base = label.split('/')[0].replace(/ \d{1,2} [a-z]{3}( \d+)?$/, '');
  if (LABEL_TONES[base]) return LABEL_TONES[base];
  const tones = ['green', 'amber', 'pink', 'blue', 'purple', 'teal'];
  return tones[[...label].reduce((a, c) => a + c.charCodeAt(0), 0) % tones.length];
};

// Delete a client after asking. Original photo files are never deleted. Returns true if deleted.
export async function deleteClient(c) {
  const ok = confirm(
    `Delete "${c.name}"?\n\n`
    + 'This removes its photos, events, people and albums from the app, its previews, '
    + '.\n\nYour original photo files, the client\'s folder in Clients\\ and exported album folders are NOT deleted.',
  );
  if (!ok) return false;
  try {
    await api(`/api/clients/${c.id}`, { method: 'DELETE' });
    return true;
  } catch (e) {
    alert(e.message);
    return false;
  }
}
