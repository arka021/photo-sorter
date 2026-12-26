// Reels: music, making a reel, its photos: request handlers (the routes are in routes/reels.js).
import fs from 'node:fs';
import path from 'node:path';
import { db } from '../config/db.js';
import { REEL_UPLOADS } from '../config/paths.js';
import { HttpError, int, wrap } from '../services/http.js';
import { OPENVERSE, appleTrack, country, getJson, jamendoId, jamendoTrack, jamendoTracks, openverseTrack, saveAppSettings } from '../services/music.js';
import { FADE, folderPhotos, reelInput, slideshowSlots } from '../services/reels.js';

export const getMusicStatus = (_req, res) => res.json({ jamendo: !!jamendoId() });

// most-played songs now, with their 30-second previews
export const getMusicTrending = wrap(async (req, res) => {
  const cc = country(req.query.country);
  const chart = await getJson(`https://rss.marketingtools.apple.com/api/v2/${cc}/music/most-played/50/songs.json`);
  const ids = (chart.feed?.results || []).map((r) => r.id);
  if (!ids.length) return res.json({ tracks: [], updated: chart.feed?.updated });
  const found = await getJson(`https://itunes.apple.com/lookup?id=${ids.join(',')}&country=${cc}&entity=song`);
  const byId = new Map((found.results || []).filter((r) => r.kind === 'song').map((r) => [String(r.trackId), r]));
  const tracks = ids.map((id, i) => {
    const r = byId.get(String(id));
    const c = chart.feed.results[i];
    return r ? appleTrack(r, i + 1) : {
      id: `apple:${id}`, source: 'apple', title: c.name, artist: c.artistName, image: c.artworkUrl100,
      preview: null, duration: null, link: c.url, rank: i + 1, inReel: false,
    };
  });
  res.json({ tracks, updated: chart.feed?.updated, country: cc });
});

// search: any song (Apple) or royalty-free music (Jamendo: text, mood/genre tag, order)
export const getMusicSearch = wrap(async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 100);
  if (req.query.source === 'free' && !jamendoId()) {
    // royalty-free without a Jamendo key: Openverse, music only, allowed for commercial use
    const tag = String(req.query.tag || '').trim().toLowerCase();
    const term = [q, /^[a-z0-9 -]{1,30}$/.test(tag) ? tag : ''].filter(Boolean).join(' ') || 'happy';
    const qs = new URLSearchParams({ q: term, category: 'music', license_type: 'commercial', source: 'jamendo,ccmixter,freesound', page_size: '20' }); // 20 = most without an account
    const data = await getJson(`${OPENVERSE}?${qs}`);
    const tracks = (data.results || []).filter((r) => r.url && (!r.duration || r.duration >= 20000)).map(openverseTrack);
    return res.json({ tracks, via: 'openverse' });
  }
  if (req.query.source === 'jamendo' || req.query.source === 'free') {
    const order = { week: 'popularity_week', month: 'popularity_month', all: 'popularity_total', new: 'releasedate_desc' }[req.query.order] || 'popularity_week';
    const params = { limit: '40', order, include: 'musicinfo' };
    if (q) params.search = q;
    const tag = String(req.query.tag || '').trim().toLowerCase();
    if (/^[a-z0-9 -]{1,30}$/.test(tag)) params.tags = tag;
    return res.json({ tracks: (await jamendoTracks(params)).map(jamendoTrack), via: 'jamendo' });
  }
  if (!q) throw new HttpError(400, 'Type a song or artist');
  const cc = country(req.query.country);
  const data = await getJson(`https://itunes.apple.com/search?${new URLSearchParams({ term: q, country: cc, media: 'music', entity: 'song', limit: '30' })}`);
  res.json({ tracks: (data.results || []).map((r) => appleTrack(r)) });
});

// Settings > Music: save (and check) the Jamendo key
export const postSettingsJamendo = wrap(async (req, res) => {
  const id = String(req.body?.clientId || '').trim();
  if (id && !/^[A-Za-z0-9]{4,64}$/.test(id)) throw new HttpError(400, 'That does not look like a Jamendo client ID');
  if (id) {
    const qs = new URLSearchParams({ client_id: id, format: 'json', limit: '1' });
    const data = await getJson(`https://api.jamendo.com/v3.0/tracks/?${qs}`, { cache: false });
    if (data.headers?.status !== 'success') throw new HttpError(400, `Jamendo did not accept this key: ${data.headers?.error_message || 'no answer'}`);
  }
  saveAppSettings({ jamendoClientId: id });
  res.json({ ok: true, jamendo: !!jamendoId() });
});

// what a reel can be made from: the client's folders (labels) and people
export const getClientsByIdReelSources = wrap(async (req, res) => {
  const pool = await db();
  const id = int(req.params.id);
  const folders = (await pool.query(`
    SELECT e.label, count(p.id)::int AS photos FROM events e JOIN photos p ON p.event_id = e.id
    WHERE e.client_id = $1 AND e.label IS NOT NULL GROUP BY e.label ORDER BY min(e.started_at), e.label`, [id])).rows;
  const people = (await pool.query(`
    SELECT f.person_cluster AS cluster, pe.name, count(DISTINCT p.id)::int AS photos
    FROM faces f JOIN photos p ON p.id = f.photo_id LEFT JOIN people pe ON pe.cluster = f.person_cluster
    WHERE p.client_id = $1 AND f.person_cluster IS NOT NULL
    GROUP BY f.person_cluster, pe.name ORDER BY count(DISTINCT p.id) DESC`, [id])).rows;
  res.json({ folders, people });
});

export const postReelsDraft = wrap(async (req, res) => {
  const pool = await db();
  const { client, seconds, pick, style } = await reelInput(pool, req.body);
  const durations = style ? style.shots : slideshowSlots(seconds);
  const draft = { mode: style ? 'demo' : 'slideshow', seconds: style ? style.length : seconds, fade: style ? 0 : FADE };
  if (!client) { // no folder: empty places, filled in the editor
    res.json({ ...draft, slots: durations.map((d) => ({ duration: d, item: null })), folderPhotos: 0 });
    return;
  }
  const photos = await folderPhotos(pool, client.id, pick);
  if (!photos.length) throw new HttpError(400, 'No photos in this folder');
  const n = durations.length;
  const chosen = photos.length <= n
    ? Array.from({ length: n }, (_, i) => photos[i % photos.length])
    : Array.from({ length: n }, (_, i) => photos[Math.floor((i * photos.length) / n)]);
  res.json({
    ...draft,
    slots: durations.map((d, i) => ({ duration: d, item: { photo: chosen[i].id } })),
    folderPhotos: photos.length,
  });
});

// a new image for a reel (not one of the client's photos)
export const postReelImagesUpload = wrap(async (req, res) => {
  if (!req.body?.length) throw new HttpError(400, 'Send a photo (JPG or PNG)');
  const ext = { 'image/png': '.png', 'image/webp': '.webp' }[req.get('content-type')] || '.jpg';
  fs.mkdirSync(REEL_UPLOADS, { recursive: true });
  const name = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}${ext}`;
  fs.writeFileSync(path.join(REEL_UPLOADS, name), req.body);
  res.json({ upload: name, url: `/api/reel-images/${name}` });
});
