// Music for reels: app settings and searching songs (Apple previews, Jamendo, Openverse).
import fs from 'node:fs';
import { SETTINGS_FILE } from '../config/paths.js';
import { HttpError } from './http.js';

// No songs are stored here. The music list comes from online services:
//  - Trending: Apple Music's chart of most-played songs in a country (no key needed), and
//    search for any song (iTunes Search); their 30-second previews play in the browser.
//  - Royalty-free: Openverse (no key), or Jamendo directly with a key (Settings > Music).
// The reel's VIDEO FILE IS ALWAYS SILENT. The chosen song only plays along in the app's preview
// (the browser plays the song next to the video); the song is added later in Instagram.
// The song is remembered next to the reel: reels/<client>/<name>.json.
// Reels are written to reels/<client>/<folder> - <song> - <time>.mp4.

export function appSettings() {
  try { return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); } catch { return {}; }
}

export function saveAppSettings(next) {
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ ...appSettings(), ...next }, null, 2));
}

export const jamendoId = () => process.env.JAMENDO_CLIENT_ID || appSettings().jamendoClientId || '';

// GET a JSON answer from a music service; answers are kept for 30 minutes
export const musicCache = new Map();

export async function getJson(url, { cache = true } = {}) {
  const hit = cache && musicCache.get(url);
  if (hit && Date.now() - hit.at < 30 * 60 * 1000) return hit.data;
  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(15000), headers: { 'User-Agent': 'PhotoSorter/1.0' } });
  } catch (e) {
    throw new HttpError(502, `Could not reach the music service. Check the internet connection. (${e.cause?.code || e.name})`);
  }
  if (!res.ok) throw new HttpError(502, `The music service answered ${res.status}`);
  const data = JSON.parse((await res.text()).trim() || '{}');
  if (cache) {
    musicCache.set(url, { at: Date.now(), data });
    if (musicCache.size > 200) musicCache.delete(musicCache.keys().next().value);
  }
  return data;
}

export const country = (v) => (/^[a-z]{2}$/i.test(String(v || '')) ? String(v).toLowerCase() : 'in');

export const appleTrack = (r, rank) => ({
  id: `apple:${r.trackId}`,
  source: 'apple',
  title: r.trackName,
  artist: r.artistName,
  album: r.collectionName,
  image: r.artworkUrl100,
  preview: r.previewUrl || null,
  duration: r.trackTimeMillis ? Math.round(r.trackTimeMillis / 1000) : null,
  link: r.trackViewUrl,
  rank,
  inReel: false,
});

export const jamendoTrack = (r) => ({
  id: `jamendo:${r.id}`,
  source: 'jamendo',
  title: r.name,
  artist: r.artist_name,
  album: r.album_name,
  image: r.image || r.album_image,
  preview: r.audio,
  duration: r.duration,
  link: r.shareurl,
  license: r.license_ccurl,
  credit: `"${r.name}" by ${r.artist_name} (${r.license_ccurl})`,
  tags: [...(r.musicinfo?.tags?.genres || []), ...(r.musicinfo?.tags?.vartags || [])].slice(0, 4),
  inReel: true,
});

export function jamendoUrl(params) {
  const id = jamendoId();
  if (!id) throw new HttpError(400, 'Add your free Jamendo key in Settings > Music first.');
  const qs = new URLSearchParams({ client_id: id, format: 'json', audioformat: 'mp32', ...params });
  return `https://api.jamendo.com/v3.0/tracks/?${qs}`;
}

export async function jamendoTracks(params) {
  const data = await getJson(jamendoUrl(params));
  if (data.headers?.status !== 'success') {
    throw new HttpError(data.headers?.code === 5 ? 400 : 502, `Jamendo: ${data.headers?.error_message || 'no answer'}`);
  }
  return data.results;
}

export const openverseTrack = (r) => ({
  id: `openverse:${r.id}`,
  source: 'openverse',
  title: r.title,
  artist: r.creator || '',
  album: r.audio_set?.title,
  image: r.thumbnail,
  preview: r.url,
  duration: r.duration ? Math.round(r.duration / 1000) : null,
  link: r.foreign_landing_url,
  license: `CC ${String(r.license || '').toUpperCase()} ${r.license_version || ''}`.trim(),
  licenseUrl: r.license_url,
  credit: r.attribution || `"${r.title}" by ${r.creator} (${r.license_url})`,
  tags: (r.genres || []).slice(0, 3),
  inReel: true,
});

export const OPENVERSE = 'https://api.openverse.org/v1/audio/';
