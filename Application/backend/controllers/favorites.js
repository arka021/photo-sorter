// Favorite songs and reel files: request handlers (the routes are in routes/favorites.js).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { db } from '../config/db.js';
import { FAV_DIR, REELS_DIR, TEMPLATES_DIR } from '../config/paths.js';
import { reveal } from '../services/files.js';
import { HttpError, wrap } from '../services/http.js';
import { job, jobStatus, startJob } from '../services/jobs.js';
import { favTrack, readFavs, readTemplate, reelEffectArgs, reelInput, reelItems, reelPath, saveFavs } from '../services/reels.js';

export const getFavorites = (_req, res) => res.json({ tracks: readFavs().map(favTrack) });

export const postFavoritesFromTemplateById = wrap(async (req, res) => {
  const t = readTemplate(req.params.id);
  if (!t) throw new HttpError(404, 'Demo reel not found');
  if (!t.audio) throw new HttpError(400, 'This demo reel has no sound');
  const list = readFavs();
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  fs.mkdirSync(FAV_DIR, { recursive: true });
  fs.copyFileSync(path.join(TEMPLATES_DIR, t.id, 'audio.m4a'), path.join(FAV_DIR, `${id}.m4a`));
  const fav = { id, title: t.name, from: t.name, duration: t.length, created: new Date().toISOString() };
  saveFavs([fav, ...list]);
  res.json({ ok: true, track: favTrack(fav) });
});

export const patchFavoritesById = wrap(async (req, res) => {
  const list = readFavs();
  const f = list.find((x) => x.id === req.params.id);
  if (!f) throw new HttpError(404, 'Song not found');
  const title = String(req.body?.title || '').trim().slice(0, 80);
  if (!title) throw new HttpError(400, 'Give it a name');
  f.title = title;
  saveFavs(list);
  res.json({ ok: true });
});

export const deleteFavoritesById = wrap(async (req, res) => {
  const list = readFavs();
  const f = list.find((x) => x.id === req.params.id);
  if (!f) throw new HttpError(404, 'Song not found');
  fs.rmSync(path.join(FAV_DIR, `${f.id}.m4a`), { force: true });
  saveFavs(list.filter((x) => x.id !== f.id));
  res.json({ ok: true });
});

// Make the video. Body: { client, label | person, seconds, template?, templateSound?, items?, music?, effect? }
//  - items: the photos chosen in the editor, in order (else they are picked automatically)
//  - template + templateSound: the demo's own sound goes INTO the video, as it is
//  - music from Favorites with inVideo: that song goes into the video
//  - any other song: the video is silent; the song only plays in the app's preview
export const postReels = wrap(async (req, res) => {
  const pool = await db();
  if (job.running) throw new HttpError(409, `"${job.title}" is still running`);
  const { client, seconds, pick, style } = await reelInput(pool, req.body);
  const args = ['make_reel.py', '--seconds', String(seconds)];
  if (client) args.push('--client', String(client.id));
  if (pick?.person !== undefined) args.push('--person', String(pick.person));
  else if (pick) args.push('--label', pick.label);
  const what = !pick ? 'mix' : pick.person !== undefined ? 'person' : pick.label;
  if (style) args.push('--template', path.join(TEMPLATES_DIR, style.id));
  args.push(...reelEffectArgs(req.body?.effect));

  const items = await reelItems(pool, req.body?.items);
  if (!client && !items) throw new HttpError(400, 'Choose the pictures of the reel first');
  if (items) {
    const file = path.join(os.tmpdir(), `photo-sorter-reel-items-${Date.now()}.json`);
    fs.writeFileSync(file, JSON.stringify(items));
    args.push('--items', file);
  }

  // the song for the preview: only what the browser needs to play it again later
  const m = req.body?.music;
  const okUrl = (v) => /^(https:\/\/[^\s"']+|\/api\/(template-files\/[\w-]+\/audio|favorite-files\/[\w-]+)\.m4a)$/.test(String(v || ''));
  let music = m && m.title ? {
    id: String(m.id || '').slice(0, 80),
    title: String(m.title).slice(0, 120),
    artist: String(m.artist || '').slice(0, 120),
    preview: okUrl(m.preview) ? String(m.preview).slice(0, 500) : null,
    image: /^https:\/\/[^\s"']+$/.test(String(m.image || '')) ? String(m.image).slice(0, 500) : null,
    start: Math.max(0, Number(m.start) || 0),
    source: String(m.source || '').slice(0, 20),
  } : null;

  const fav = music?.source === 'favorite' && m.inVideo ? readFavs().find((f) => `fav:${f.id}` === music.id) : null;
  // the sound of a demo reel: of the demo whose cuts are used, or of any other demo
  const soundOf = req.body?.soundTemplate ? readTemplate(String(req.body.soundTemplate))
    : req.body?.templateSound ? style : null;
  if (req.body?.soundTemplate && !soundOf) throw new HttpError(404, 'The demo reel of this song was deleted');
  if (soundOf && !soundOf.audio) throw new HttpError(400, `“${soundOf.name}” has no sound`);
  if (soundOf) {
    args.push('--song-file', path.join(TEMPLATES_DIR, soundOf.id, 'audio.m4a'), '--raw-audio', '--start', '0',
      '--song-title', `${soundOf.name} (demo sound)`.slice(0, 60));
    music = { id: `template:${soundOf.id}`, title: `${soundOf.name} (demo's sound)`, artist: '', preview: null, image: null, start: 0, source: 'template', inVideo: true };
  } else if (fav) {
    args.push('--song-file', path.join(FAV_DIR, `${fav.id}.m4a`), '--start', String(music.start), '--song-title', fav.title.slice(0, 60));
    music = { ...music, preview: null, inVideo: true };
  } else {
    args.push('--no-music', '--song-title', (music ? music.title : style ? style.name : 'no music').slice(0, 60));
  }
  startJob(
    { kind: 'reel', title: style ? `Making a reel like "${style.name}" (${what})` : `Making a ${seconds}s reel (${what}${music ? `, ${music.title}` : ''})`, clientId: client?.id ?? null, clientName: client?.name ?? 'Without client' },
    [{ id: 'reel', label: 'Making the reel', args }],
  );
  job.reelMusic = music;
  res.json(jobStatus());
});

export const getReels = (_req, res) => {
  const out = [];
  if (fs.existsSync(REELS_DIR)) {
    for (const c of fs.readdirSync(REELS_DIR, { withFileTypes: true })) {
      if (!c.isDirectory()) continue;
      for (const f of fs.readdirSync(path.join(REELS_DIR, c.name), { withFileTypes: true })) {
        if (!f.isFile() || !f.name.toLowerCase().endsWith('.mp4')) continue;
        const full = path.join(REELS_DIR, c.name, f.name);
        const st = fs.statSync(full);
        let music = null;
        try { music = JSON.parse(fs.readFileSync(full.replace(/\.mp4$/i, '.json'), 'utf8')).music; } catch { /* no song */ }
        out.push({ file: `${c.name}/${f.name}`, client: c.name, name: f.name, size: st.size, created: st.mtime, music });
      }
    }
  }
  res.json({ reels: out.sort((a, b) => b.created - a.created), folder: REELS_DIR });
};

export const postReelsReveal = wrap(async (req, res) => {
  reveal(reelPath(req.body?.file), true);
  res.json({ ok: true });
});

export const postReelsDelete = wrap(async (req, res) => {
  const full = reelPath(req.body?.file);
  fs.rmSync(full, { force: true });
  fs.rmSync(full.replace(/\.mp4$/i, '.txt'), { force: true });
  fs.rmSync(full.replace(/\.mp4$/i, '.json'), { force: true });
  res.json({ ok: true });
});
