import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api, fmtBytes, labelText, personName, useApi } from '../api.js';
import Icon from '../components/Icon.jsx';
import Modal from '../components/Modal.jsx';
import { ReelEditor } from '../components/ReelEditor.jsx';
import { useJob } from '../jobs.jsx';

// ---------- Reels: music from the internet + a short video from one folder ----------
// Nothing is stored on this PC except the finished reels.
//  - Trending: Apple Music's most-played chart (India by default) and search for any song.
//  - Royalty-free: Creative Commons music (Openverse, no key; or Jamendo with a key).
// The reel's video file is always SILENT. In the preview the chosen song plays along, in step
// with the video (the browser plays it); Download gives the silent video, and the song is
// added in Instagram.
// Demo reels: upload a sample reel; its shots and cut times are read, and "Use this style"
// makes the customer's reel with the same rhythm (and the demo's sound in the preview).
// Favorites: songs copied from demo reels (kept on this PC); they can go into the video.
// Before the video is made, "Choose photos" opens the editor: every photo can be changed
// (another photo or a new upload) and a live preview shows the reel at once.

const LENGTHS = [15, 30, 45, 60];
const COUNTRIES = [['in', 'India'], ['us', 'USA'], ['gb', 'UK'], ['ae', 'UAE'], ['bd', 'Bangladesh']];
const MOODS = ['romantic', 'happy', 'love', 'wedding', 'indian', 'acoustic', 'piano', 'cinematic', 'dance', 'chill'];
const SHORTLIST_KEY = 'photo-sorter-shortlist';
const fmtTime = (s) => (s || s === 0 ? `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}` : '');
const reelUrl = (file) => `/api/reel-files/${file.split('/').map(encodeURIComponent).join('/')}`;
const songText = (t) => `${t.title}${t.artist ? ` – ${t.artist}` : ''}`;

function useShortlist() {
  const [list, setList] = useState(() => {
    try { return JSON.parse(localStorage.getItem(SHORTLIST_KEY)) || []; } catch { return []; }
  });
  useEffect(() => { localStorage.setItem(SHORTLIST_KEY, JSON.stringify(list)); }, [list]);
  const has = (t) => list.some((x) => x.id === t.id);
  const toggle = (t) => setList((l) => (l.some((x) => x.id === t.id) ? l.filter((x) => x.id !== t.id) : [...l, t]));
  return { list, has, toggle, clear: () => setList([]) };
}

// one <audio> for the whole page: playing a song stops the one before
function usePlayer() {
  const audio = useRef(null);
  const [playing, setPlaying] = useState(null);
  useEffect(() => () => audio.current?.pause(), []);
  const play = (t, from = 0) => {
    if (playing === t.id) { audio.current?.pause(); setPlaying(null); return; }
    audio.current?.pause();
    if (!t.preview) return;
    const a = new Audio(t.preview);
    a.currentTime = from;
    a.onended = () => setPlaying(null);
    a.play().catch(() => setPlaying(null));
    audio.current = a;
    setPlaying(t.id);
  };
  const stop = () => { audio.current?.pause(); setPlaying(null); };
  return { playing, play, stop };
}

export default function ReelsPage() {
  const { job, finished } = useJob();
  const reels = useApi('/api/reels', finished);
  const shortlist = useShortlist();
  const player = usePlayer();
  const [music, setMusic] = useState(null); // { ...track, start }
  const [preview, setPreview] = useState(null); // { file, music }
  const [style, setStyle] = useState(null); // a demo reel (template) to copy
  const templates = useApi('/api/templates');
  const favorites = useApi('/api/favorites');
  // long royalty-free songs: skip the quiet intro. Apple previews are already the catchy 30 s.
  const use = (t) => setMusic({ ...t, start: t.source !== 'apple' && t.duration > 90 ? 20 : 0 });

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Reels</h1>
          <p className="sub">Find a song, let the customer choose, then make a vertical video from one folder.</p>
        </div>
      </div>
      <MakeReel job={job} music={music} setMusic={setMusic} player={player} onMade={setPreview} style={style} setStyle={setStyle} templates={templates.data?.templates || []} />
      <DemoReels templates={templates} style={style} onFavorite={favorites.reload} onUse={(t) => {
        setStyle(t);
        document.querySelector('.content')?.scrollTo({ top: 0, behavior: 'smooth' });
      }} onDeleted={(t) => { if (style?.id === t.id) setStyle(null); templates.reload(); }} />
      <Shortlist shortlist={shortlist} onUse={use} player={player} />
      <MusicBrowser shortlist={shortlist} player={player} favorites={favorites} onUse={(t) => {
        use(t);
        document.querySelector('.content')?.scrollTo({ top: 0, behavior: 'smooth' });
      }} />
      <ReelList reels={reels} onPreview={setPreview} />
      {preview && (
        <ReelPreview reel={preview} onClose={() => setPreview(null)}
          onDeleted={() => { setPreview(null); reels.reload(); }}
          onAnother={() => {
            setPreview(null);
            document.getElementById('find-music')?.scrollIntoView({ behavior: 'smooth' });
          }} />
      )}
    </>
  );
}

// ---------- make a reel ----------

function MakeReel({ job, music, setMusic, player, onMade, style, setStyle, templates }) {
  const [params] = useSearchParams();
  const clients = useApi('/api/clients');
  // null: not chosen yet (the first client is taken); '': no client, the pictures are chosen by hand
  const [client, setClient] = useState(params.get('client') || null);
  const [source, setSource] = useState(params.get('label') ? `label:${params.get('label')}` : params.get('person') ? `person:${params.get('person')}` : '');
  const [seconds, setSeconds] = useState(30);
  const [error, setError] = useState(null);
  const [sources, setSources] = useState(null);
  const [made, setMade] = useState(null); // the music used for the reel being made
  // the song: 'demo:<template id>' (a demo's own sound, goes into the video), 'list' (the song
  // chosen below), 'none' (silent), or '' (not chosen yet)
  const [songChoice, setSongChoice] = useState('');
  const [favInVideo, setFavInVideo] = useState(true); // a favorite song goes into the video
  const [draft, setDraft] = useState(null); // the photos, editable, before the video is made
  const [drafting, setDrafting] = useState(false);
  const watching = useRef(false);
  const withAudio = templates.filter((t) => t.audioUrl);

  useEffect(() => {
    if (client === null && clients.data) setClient(clients.data[0] ? String(clients.data[0].id) : '');
  }, [client, clients.data]);

  useEffect(() => {
    setSources(null);
    if (!client) return undefined;
    let alive = true;
    api(`/api/clients/${client}/reel-sources`).then((d) => {
      if (!alive) return;
      setSources(d);
      setSource((cur) => {
        const ok = (cur.startsWith('label:') && d.folders.some((f) => `label:${f.label}` === cur))
          || (cur.startsWith('person:') && d.people.some((p) => `person:${p.cluster}` === cur));
        return ok ? cur : d.folders[0] ? `label:${d.folders[0].label}` : '';
      });
    }).catch((e) => alive && setError(e.message));
    return () => { alive = false; };
  }, [client]);

  // a demo chosen as the sequence: its own song too, unless a song was already chosen
  useEffect(() => {
    if (style?.audioUrl) setSongChoice((cur) => (cur ? cur : `demo:${style.id}`));
  }, [style?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  // a song picked in the list below ("Use for reel") becomes the reel's song
  useEffect(() => {
    if (music) setSongChoice('list');
    else setSongChoice((cur) => (cur === 'list' ? '' : cur));
  }, [music?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  // a demo deleted: forget its song
  useEffect(() => {
    if (songChoice.startsWith('demo:') && templates.length && !withAudio.some((t) => `demo:${t.id}` === songChoice)) setSongChoice('');
  }, [templates]); // eslint-disable-line react-hooks/exhaustive-deps

  const i0 = source.indexOf(':');
  const pick = !client ? null : source.startsWith('person:') ? { person: Number(source.slice(i0 + 1)) } : { label: source.slice(i0 + 1) };
  const base = { client: client || '', seconds, template: style?.id, ...(pick || {}) };
  // a new folder, sequence or length: the photos are chosen again
  useEffect(() => { setDraft(null); }, [client, source, style?.id, seconds]);

  // the song heard in the preview (and, for a demo's sound or a favorite, in the video)
  const soundDemo = songChoice.startsWith('demo:') ? templates.find((t) => `demo:${t.id}` === songChoice) : null;
  const song = soundDemo ? {
    id: `template:${soundDemo.id}`, title: `${soundDemo.name} (demo's sound)`, artist: '', preview: soundDemo.audioUrl,
    image: null, start: 0, source: 'template',
  } : songChoice === 'list' ? music : null;
  const favSong = songChoice === 'list' && music?.source === 'favorite';
  const empty = draft ? draft.slots.filter((x) => !x.item).length : 0;
  const needsSource = client && !source;

  const choosePhotos = async () => {
    setError(null);
    setDrafting(true);
    try {
      setDraft(await api('/api/reels/draft', { method: 'POST', body: base }));
    } catch (e) {
      setError(e.message);
    } finally {
      setDrafting(false);
    }
  };

  const make = async () => {
    setError(null);
    if (!songChoice) { setError('Choose the song first (or “No song”).'); return; }
    if (empty) { setError(`${empty} place${empty > 1 ? 's have' : ' has'} no picture yet.`); return; }
    try {
      await api('/api/reels', {
        method: 'POST',
        body: {
          ...base, soundTemplate: soundDemo?.id, items: draft?.slots.map((x) => x.item),
          effect: draft?.effect?.on ? draft.effect : null, // this reel's effect; none unless turned on
          music: song ? {
            id: song.id, title: song.title, artist: song.artist, preview: song.preview,
            image: song.image, start: Number(song.start) || 0, source: song.source, inVideo: favSong && favInVideo,
          } : null,
        },
      });
      setMade(soundDemo || (favSong && favInVideo) ? { title: song.title, inVideo: true } : song);
      watching.current = true;
    } catch (e) {
      setError(e.message);
    }
  };

  const mine = job.kind === 'reel';
  const done = mine && !job.running && watching.current;

  useEffect(() => {
    if (done && job.exitCode === 0 && job.result?.reel) {
      player.stop();
      onMade({ file: job.result.reel, music: job.result.music || made });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [done, job.exitCode, job.result?.reel]);

  return (
    <div className="panel reel-maker">
      <h3>Make a reel</h3>

      <div className="reel-steps">
        <div className="field">
          <span>1. Sequence <span className="muted small">(required)</span></span>
          <select value={style?.id || ''} onChange={(e) => setStyle(templates.find((t) => t.id === e.target.value) || null)}>
            <option value="">Simple slideshow with soft fades</option>
            {templates.length > 0 && (
              <optgroup label="Cut like a demo reel">
                {templates.map((t) => <option key={t.id} value={t.id}>{t.name} · {t.shots.length} pictures · {fmtTime(t.length)}</option>)}
              </optgroup>
            )}
          </select>
          {style ? (
            <div className="chosen-song slim">
              <img src={style.thumbUrl} alt="" />
              <div className="song-main">
                <b>Cut like “{style.name}”</b>
                <span className="muted small">{style.shots.length} pictures, changed at the same moments · {fmtTime(style.length)}</span>
              </div>
            </div>
          ) : (
            <div className="seg">
              {LENGTHS.map((n) => <button key={n} type="button" className={seconds === n ? 'on' : ''} onClick={() => setSeconds(n)}>{n} s</button>)}
            </div>
          )}
        </div>

        <div className="field">
          <span>2. Song <span className="muted small">(required)</span></span>
          <select value={songChoice} onChange={(e) => setSongChoice(e.target.value)} className={songChoice ? '' : 'needs'}>
            <option value="" disabled>Choose the song…</option>
            {withAudio.length > 0 && (
              <optgroup label="The song of a demo reel (goes into the video)">
                {withAudio.map((t) => <option key={t.id} value={`demo:${t.id}`}>♫ {t.name}{t.id === style?.id ? ' (same as the sequence)' : ''}</option>)}
              </optgroup>
            )}
            <optgroup label="Other">
              <option value="list" disabled={!music}>{music ? `♫ ${songText(music)}` : 'A song from the list below (pick one with “Use for reel”)'}</option>
              <option value="none">No song (silent video)</option>
            </optgroup>
          </select>
          {soundDemo && (
            <div className="muted small">The demo's own sound goes into the video, from the start. If it is copyrighted, Instagram may mute the reel; then add the same song in Instagram.
              {style && soundDemo.id !== style.id && Math.abs(soundDemo.length - style.length) > 1 && <> The song is {fmtTime(soundDemo.length)} long, the sequence {fmtTime(style.length)}: it is cut to the sequence.</>}
            </div>
          )}
          {songChoice === 'list' && music && (
            <div className="chosen-song">
              {music.image && <img src={music.image} alt="" />}
              <div className="song-main">
                <b>{songText(music)}</b>
                <span className="muted small">{favSong
                  ? (favInVideo ? 'Your favorite: goes into the video.' : 'Plays in the preview only; the video has no sound.')
                  : 'Plays in the preview only. The downloaded video has no sound: add this song in Instagram.'}</span>
              </div>
              {music.preview && (
                <label className="small muted start-at">
                  Starts at (sec)
                  <input type="number" min="0" value={music.start} onChange={(e) => setMusic({ ...music, start: e.target.value })} />
                  <button type="button" className="icon-btn" title="Listen from here" onClick={() => player.play(music, Number(music.start) || 0)}>
                    <Icon name={player.playing === music.id ? 'stop' : 'play'} size={15} />
                  </button>
                </label>
              )}
              <button className="btn ghost" onClick={() => setMusic(null)}>Remove</button>
            </div>
          )}
          {favSong && (
            <label className="check-line">
              <input type="checkbox" checked={favInVideo} onChange={(e) => setFavInVideo(e.target.checked)} />
              <span><b>Put this song into the video</b> <span className="muted small">(if it is copyrighted, Instagram may mute the reel)</span></span>
            </label>
          )}
        </div>

        <div className="field">
          <span>3. Pictures from a client's folder <span className="muted small">(optional)</span></span>
          <div className="reel-form">
            <select value={client ?? ''} onChange={(e) => setClient(e.target.value)}>
              <option value="">No client: I choose every picture myself</option>
              {(clients.data || []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
            {client && (
              <select value={source} onChange={(e) => setSource(e.target.value)} disabled={!sources}>
                {!sources && <option>Loading…</option>}
                {sources?.folders.length > 0 && (
                  <optgroup label="Folders">
                    {sources.folders.map((f) => <option key={f.label} value={`label:${f.label}`}>{labelText(f.label)} ({f.photos})</option>)}
                  </optgroup>
                )}
                {sources?.people.length > 0 && (
                  <optgroup label="People">
                    {sources.people.map((p) => <option key={p.cluster} value={`person:${p.cluster}`}>{personName(p)} ({p.photos})</option>)}
                  </optgroup>
                )}
              </select>
            )}
          </div>
          <div className="muted small">{client
            ? 'The places are filled with photos of this folder; change any of them with pictures of your demo reels or uploads.'
            : 'The places start empty: fill them with pictures of your demo reels (each demo in its own box) or upload photos.'}</div>
        </div>
      </div>

      {draft && (
        <div className="field reel-music">
          <span>Photos and preview</span>
          <ReelEditor draft={draft} setDraft={setDraft} song={song} client={client} pick={pick} styleId={style?.id} templates={templates} />
        </div>
      )}

      {error && <div className="form-error">{error}</div>}
      <div className="reel-actions">
        {draft ? (
          <>
            <button className="btn primary big" disabled={job.running || !songChoice || empty > 0} onClick={make}>
              <Icon name="film" size={17} /> {job.running && mine ? 'Making…' : 'Make video'}
            </button>
            {!songChoice && <span className="muted small">Choose the song first.</span>}
            {empty > 0 && <span className="muted small">{empty} place{empty > 1 ? 's' : ''} still without a picture.</span>}
            <button className="btn" disabled={drafting} onClick={() => { if (confirm('Start the pictures again? Your changes are lost.')) choosePhotos(); }} title="Start the pictures again">{client ? 'Pick photos again' : 'Start again'}</button>
          </>
        ) : (
          <button className="btn primary big" disabled={drafting || needsSource} onClick={choosePhotos}>
            <Icon name="grid" size={17} /> {drafting ? 'Opening…' : client ? 'Choose photos' : 'Choose the pictures'}
          </button>
        )}
        {job.running && !mine && <span className="muted small">Wait for “{job.title}” to finish.</span>}
        {mine && job.running && (
          <div className="reel-progress">
            <div className="bar"><div style={{ width: `${Math.max(3, job.total ? Math.round((job.done / job.total) * 100) : 3)}%` }} /></div>
            <span className="muted small">{job.title} · usually under a minute</span>
          </div>
        )}
      </div>
      {done && job.exitCode !== 0 && <div className="form-error">{job.error}</div>}
      {done && job.exitCode === 0 && job.result?.reel && (
        <div className="notice reel-ready">
          <b>Your reel is ready.</b>
          <button className="btn small-btn" onClick={() => onMade({ file: job.result.reel, music: job.result.music || made })}>
            <Icon name="play" size={14} /> Preview
          </button>
        </div>
      )}
    </div>
  );
}

function InstagramSteps({ song }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    await navigator.clipboard.writeText(songText(song)).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };
  return (
    <div className="notice insta-steps">
      <b>Add the song in Instagram</b>
      <ol>
        <li>Send this video to your phone and open Instagram → <b>+</b> → <b>Reel</b> → choose the video.</li>
        <li>Tap <b>Audio</b> (♫) and search: <b>{songText(song)}</b></li>
        <li>Pick the part of the song you like and share.</li>
      </ol>
      <button className="btn small-btn" onClick={copy}><Icon name={copied ? 'check' : 'copy'} size={14} /> {copied ? 'Copied' : 'Copy song name'}</button>
    </div>
  );
}

// ---------- demo reels (templates) ----------

function DemoReels({ templates, style, onUse, onDeleted, onFavorite }) {
  const [saved, setSaved] = useState(null); // template id just saved
  const favorite = async (t) => {
    try {
      await api(`/api/favorites/from-template/${t.id}`, { method: 'POST' });
      setSaved(t.id);
      setTimeout(() => setSaved(null), 2500);
      onFavorite();
    } catch (e) {
      alert(e.message);
    }
  };
  const input = useRef(null);
  const [busy, setBusy] = useState(null); // file name being read
  const [error, setError] = useState(null);

  const upload = async (file) => {
    if (!file) return;
    setError(null);
    setBusy(file.name);
    try {
      const res = await fetch(`/api/templates/upload?name=${encodeURIComponent(file.name)}`, { method: 'POST', body: file });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || res.statusText);
      templates.reload();
    } catch (e) {
      setError(`${file.name}: ${e.message}`);
    } finally {
      setBusy(null);
    }
  };
  const rename = async (t) => {
    const name = prompt('Name of this demo reel:', t.name);
    if (!name?.trim()) return;
    try {
      await api(`/api/templates/${t.id}`, { method: 'PATCH', body: { name } });
      templates.reload();
    } catch (e) {
      alert(e.message);
    }
  };
  const del = async (t) => {
    if (!confirm(`Delete the demo reel "${t.name}"?`)) return;
    try {
      await api(`/api/templates/${t.id}`, { method: 'DELETE' });
      onDeleted(t);
    } catch (e) {
      alert(e.message);
    }
  };

  const list = templates.data?.templates || [];
  return (
    <div className="panel">
      <div className="song-head">
        <h3>Demo reels</h3>
        <span className="grow" />
        <input ref={input} type="file" accept="video/*" hidden onChange={(e) => { upload(e.target.files[0]); e.target.value = ''; }} />
        <button className="btn primary" disabled={!!busy} onClick={() => input.current.click()}>
          <Icon name="plus" size={16} /> {busy ? 'Reading the demo…' : 'Upload a demo reel'}
        </button>
      </div>
      <p className="muted small">
        Upload a sample reel the customer likes. The app finds its shots and the exact moments it cuts (often on the beat).
        “Use this style” makes the customer's reel with their own photos, the same number of shots and the same cuts.
        Text, stickers and colour filters of the demo are not copied.
      </p>
      {busy && <div className="notice small">Reading “{busy}”: finding the cuts…</div>}
      {error && <div className="form-error">{error}</div>}
      {list.length > 0 ? (
        <div className="reel-grid">
          {list.map((t) => (
            <div key={t.id} className={`reel-card ${style?.id === t.id ? 'chosen' : ''}`}>
              <video src={t.demoUrl} poster={t.thumbUrl} controls preload="none" playsInline />
              <div className="reel-name" title={t.name}>{t.name}</div>
              <div className="muted small">{t.shots.length} shots · {fmtTime(t.length)}{t.audio ? ' · with sound' : ''}</div>
              <div className="reel-buttons">
                <button className={`btn small-btn ${style?.id === t.id ? 'primary' : ''}`} onClick={() => onUse(t)}>
                  {style?.id === t.id ? <><Icon name="check" size={14} /> Chosen</> : 'Use this style'}
                </button>
                {t.audio && (
                  <button className="btn small-btn" onClick={() => favorite(t)} title="Copy this demo's song into ♥ Favorites">
                    {saved === t.id ? <><Icon name="check" size={14} /> Saved</> : '♥ Save song'}
                  </button>
                )}
                <button className="icon-btn" title="Rename" onClick={() => rename(t)}><Icon name="edit" size={15} /></button>
                <button className="icon-btn" title="Delete" onClick={() => del(t)}><Icon name="trash" size={15} /></button>
              </div>
            </div>
          ))}
        </div>
      ) : !busy && <div className="muted small">No demo reels yet.</div>}
    </div>
  );
}

// ---------- the customer's shortlist ----------

function Shortlist({ shortlist, onUse, player }) {
  const [copied, setCopied] = useState(false);
  if (!shortlist.list.length) return null;
  const copy = async () => {
    const lines = shortlist.list.map((t, i) => `${i + 1}. ${songText(t)}`);
    const text = `Songs for your reel:\n${lines.join('\n')}\n\nReply with the number you like.`;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      prompt('Copy this list:', text);
    }
  };
  return (
    <div className="panel">
      <div className="song-head">
        <h3>Shortlist for the customer ({shortlist.list.length})</h3>
        <span className="grow" />
        <button className="btn ghost" onClick={() => confirm('Clear the shortlist?') && shortlist.clear()}>Clear</button>
        <button className="btn primary" onClick={copy}><Icon name={copied ? 'check' : 'copy'} size={16} /> {copied ? 'Copied' : 'Copy list for customer'}</button>
      </div>
      <p className="muted small">Send the list on WhatsApp; when the customer answers, click “Use for reel” on their song.</p>
      <div className="songs">
        {shortlist.list.map((t, i) => <TrackRow key={t.id} t={t} n={i + 1} player={player} shortlist={shortlist} onUse={onUse} />)}
      </div>
    </div>
  );
}

// ---------- find music ----------

function MusicBrowser({ shortlist, player, onUse, favorites }) {
  const status = useApi('/api/music/status');
  const [tab, setTab] = useState('trending');
  const [cc, setCc] = useState('in');
  const [q, setQ] = useState('');
  const [query, setQuery] = useState(''); // what was searched
  const [tag, setTag] = useState('');
  const [order, setOrder] = useState('week');
  const [state, setState] = useState({ loading: false, data: null, error: null });

  const url = tab === 'favorites' ? null : tab === 'trending'
    ? (query ? `/api/music/search?${new URLSearchParams({ q: query, country: cc })}` : `/api/music/trending?country=${cc}`)
    : `/api/music/search?${new URLSearchParams({ source: 'free', q: query, tag, order })}`;
  const jamendo = !!status.data?.jamendo;

  useEffect(() => {
    if (!url) return undefined;
    let alive = true;
    setState({ loading: true, data: null, error: null });
    api(url).then((data) => alive && setState({ loading: false, data, error: null }))
      .catch((error) => alive && setState({ loading: false, data: null, error }));
    return () => { alive = false; };
  }, [url]);

  const switchTab = (t) => { setTab(t); setQ(''); setQuery(''); };

  return (
    <div className="panel" id="find-music">
      <div className="song-head">
        <h3>Find music</h3>
        <div className="seg">
          <button className={tab === 'trending' ? 'on' : ''} onClick={() => switchTab('trending')}>🔥 Trending songs</button>
          <button className={tab === 'free' ? 'on' : ''} onClick={() => switchTab('free')}>♫ Royalty-free</button>
          <button className={tab === 'favorites' ? 'on' : ''} onClick={() => switchTab('favorites')}>
            ♥ Favorites{favorites.data?.tracks.length ? ` (${favorites.data.tracks.length})` : ''}
          </button>
        </div>
      </div>
      {tab === 'favorites' ? <Favorites favorites={favorites} player={player} shortlist={shortlist} onUse={onUse} /> : <>
      <form className="music-search" onSubmit={(e) => { e.preventDefault(); setQuery(q.trim()); }}>
        <div className="folder-input grow">
          <span className="folder-btn"><Icon name="search" size={16} /></span>
          <input type="text" value={q} onChange={(e) => setQ(e.target.value)}
            placeholder={tab === 'trending' ? 'Search any song or artist, e.g. Arijit Singh' : 'Search royalty-free music, e.g. romantic piano'} />
          {query && <button type="button" className="btn ghost small-btn" onClick={() => { setQ(''); setQuery(''); }}>Clear</button>}
        </div>
        {tab === 'trending' && (
          <select value={cc} onChange={(e) => setCc(e.target.value)} className="plain-select" title="Country">
            {COUNTRIES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        )}
        <button className="btn">Search</button>
      </form>
      {tab === 'free' && (
        <div className="music-filters">
          <div className="chips">
            <button className={`chip ${!tag ? 'on' : ''}`} onClick={() => setTag('')}>Any mood</button>
            {MOODS.map((m) => <button key={m} className={`chip ${tag === m ? 'on' : ''}`} onClick={() => setTag(m)}>{labelText(m)}</button>)}
          </div>
          {jamendo && (
            <div className="seg">
              {[['week', 'Popular this week'], ['month', 'This month'], ['all', 'All time'], ['new', 'Newest']].map(([v, l]) => (
                <button key={v} className={order === v ? 'on' : ''} onClick={() => setOrder(v)}>{l}</button>
              ))}
            </div>
          )}
        </div>
      )}
      <p className="muted small">
        {tab === 'trending'
          ? <>Most-played songs right now (Apple Music chart), or search any song. You hear a 30-second part of each song.</>
          : <>Creative Commons music from Jamendo, ccMixter and more.</>}
        {' '}The song plays with the reel in the preview; the downloaded video has no sound, and you add the song in Instagram.
      </p>

      {state.loading ? <div className="empty">Loading music…</div>
        : state.error ? <div className="form-error">{state.error.message}</div>
          : state.data && (
            <div className="songs">
              {state.data.tracks.map((t) => <TrackRow key={t.id} t={t} n={t.rank} player={player} shortlist={shortlist} onUse={onUse} />)}
              {!state.data.tracks.length && <div className="muted">Nothing found.</div>}
            </div>
          )}
      </>}
    </div>
  );
}

function Favorites({ favorites, player, shortlist, onUse }) {
  const list = favorites.data?.tracks || [];
  const rename = async (t) => {
    const title = prompt('Name of this song:', t.title);
    if (!title?.trim()) return;
    try {
      await api(`/api/favorites/${t.favId}`, { method: 'PATCH', body: { title } });
      favorites.reload();
    } catch (e) {
      alert(e.message);
    }
  };
  const del = async (t) => {
    if (!confirm(`Delete "${t.title}" from Favorites?`)) return;
    if (player.playing === t.id) player.stop();
    try {
      await api(`/api/favorites/${t.favId}`, { method: 'DELETE' });
      favorites.reload();
    } catch (e) {
      alert(e.message);
    }
  };
  return (
    <>
      <p className="muted small">
        Songs you copied from demo reels (“♥ Save song” on a demo). They are kept on this PC and can go into the video.
      </p>
      {list.length ? (
        <div className="songs">
          {list.map((t) => (
            <TrackRow key={t.id} t={t} player={player} shortlist={shortlist} onUse={onUse} extra={(
              <>
                <button className="icon-btn" title="Rename" onClick={() => rename(t)}><Icon name="edit" size={15} /></button>
                <button className="icon-btn" title="Delete" onClick={() => del(t)}><Icon name="trash" size={15} /></button>
              </>
            )} />
          ))}
        </div>
      ) : (
        <div className="empty-state">
          <b>No favorite songs yet</b>
          <span className="muted">Upload a demo reel above and click “♥ Save song” on it.</span>
        </div>
      )}
    </>
  );
}

function TrackRow({ t, n, player, shortlist, onUse, extra }) {
  const on = shortlist.has(t);
  return (
    <div className={`song ${player.playing === t.id ? 'playing' : ''}`}>
      {n ? <span className="rank">{n}</span> : null}
      {t.image ? <img className="cover" src={t.image} alt="" loading="lazy" /> : <span className="cover" />}
      <button className="play-btn" disabled={!t.preview} onClick={() => player.play(t)} title={t.preview ? 'Play' : 'No preview'}>
        <Icon name={player.playing === t.id ? 'stop' : 'play'} size={15} />
      </button>
      <div className="song-main">
        <b title={t.title}>{t.title}</b>
        <span className="muted small">{[t.artist, fmtTime(t.duration), ...(t.tags || [])].filter(Boolean).join(' · ')}</span>
      </div>
      <button className={`chip ${on ? 'on' : ''}`} onClick={() => shortlist.toggle(t)} title="Shortlist for the customer">★ {on ? 'Shortlisted' : 'Shortlist'}</button>
      <button className="btn small-btn" onClick={() => onUse(t)}>Use for reel</button>
      {extra}
    </div>
  );
}

// ---------- reels made ----------

// The finished reel, big. The video file is silent: the chosen song plays next to it, kept in
// step (play, pause, seek, loop, volume). Download is only here, after watching it, and gives
// the silent video.
function ReelPreview({ reel, onClose, onDeleted, onAnother }) {
  const video = useRef(null);
  const audio = useRef(null);
  const [blocked, setBlocked] = useState(false);
  const name = reel.file.split('/').pop();
  const inVideo = !!reel.music?.inVideo; // the sound is in the video file itself
  const song = !inVideo && reel.music?.preview ? reel.music : null;

  useEffect(() => {
    const v = video.current;
    if (!v) return undefined;
    const a = song ? new Audio(song.preview) : null;
    audio.current = a;
    const start = Number(song?.start) || 0;
    if (a) a.loop = true;
    // where the song should be for the video's current time
    const want = () => {
      const t = start + v.currentTime;
      return a.duration && t >= a.duration ? t % a.duration : t;
    };
    const sync = () => {
      if (a && Math.abs(a.currentTime - want()) > 0.25) a.currentTime = want();
    };
    const onPlay = () => {
      if (!a) return;
      sync();
      a.play().then(() => setBlocked(false)).catch(() => setBlocked(true));
    };
    const onPause = () => a?.pause();
    const onVolume = () => { if (a) { a.volume = v.volume; a.muted = v.muted; } };
    v.addEventListener('play', onPlay);
    v.addEventListener('pause', onPause);
    v.addEventListener('seeked', sync);
    v.addEventListener('timeupdate', sync); // also catches the jump back when the video loops
    v.addEventListener('volumechange', onVolume);
    v.addEventListener('waiting', onPause);
    v.addEventListener('playing', onPlay);
    v.play().catch(() => setBlocked(true)); // the browser may wait for a click on play
    return () => {
      for (const [ev, fn] of [['play', onPlay], ['pause', onPause], ['seeked', sync], ['timeupdate', sync],
        ['volumechange', onVolume], ['waiting', onPause], ['playing', onPlay]]) v.removeEventListener(ev, fn);
      a?.pause();
      audio.current = null;
    };
  }, [reel.file, song?.preview, song?.start]);

  const del = async () => {
    if (!confirm('Delete this reel?')) return;
    try {
      await api('/api/reels/delete', { method: 'POST', body: { file: reel.file } });
      onDeleted();
    } catch (e) {
      alert(e.message);
    }
  };

  return (
    <Modal onClose={onClose} width={760} className="reel-preview">
      <div className="reel-preview-body">
        <div className="reel-stage">
          <video ref={video} src={reelUrl(reel.file)} controls playsInline loop />
          {blocked && (
            <button className="reel-play big-play" onClick={() => { video.current.currentTime = 0; video.current.play(); }} title="Play with music">
              <Icon name="play" size={30} />
            </button>
          )}
        </div>
        <div className="reel-preview-side">
          <div className="modal-head">
            <div>
              <h2>Preview</h2>
              <p className="muted">{inVideo ? 'The video has the demo’s song in it, in the same timing.' : song ? 'The song plays here so you can see how it fits.' : 'This reel has no song chosen.'}</p>
            </div>
            <button className="icon-btn" onClick={onClose} aria-label="Close"><Icon name="close" /></button>
          </div>
          {song && (
            <div className="chosen-song">
              {song.image && <img src={song.image} alt="" />}
              <div className="song-main">
                <b>♫ {songText(song)}</b>
                <span className="muted small">from {fmtTime(Number(song.start) || 0)} · preview only</span>
              </div>
            </div>
          )}
          {inVideo ? (
            <div className="notice small preview-note">
              🔊 <b>The downloaded video has the demo's song in it.</b> If Instagram mutes it because of copyright, add the same song in Instagram instead.
            </div>
          ) : (
            <>
              <div className="notice small preview-note">
                🔇 <b>The downloaded video has no sound.</b> {song ? 'Add the song in Instagram when you post it.' : ''}
              </div>
              {reel.music && <InstagramSteps song={reel.music} />}
            </>
          )}
          <div className="muted small mono reel-file">{name}</div>
          <div className="reel-preview-actions">
            <a className="btn primary big" href={reelUrl(reel.file)} download={name}><Icon name="download" size={17} /> {inVideo ? 'Download video (with song)' : 'Download video (no sound)'}</a>
            <button className="btn" onClick={onAnother}><Icon name="music" size={16} /> Try another song</button>
            <button className="btn" onClick={() => api('/api/reels/reveal', { method: 'POST', body: { file: reel.file } }).catch((e) => alert(e.message))}>
              <Icon name="folder" size={16} /> Show in folder
            </button>
            <button className="btn danger" onClick={del}><Icon name="trash" size={16} /> Delete</button>
          </div>
        </div>
      </div>
    </Modal>
  );
}

function ReelList({ reels, onPreview }) {
  const [deleting, setDeleting] = useState(null); // file being deleted, or 'many'
  const [selecting, setSelecting] = useState(false);
  const [picked, setPicked] = useState(() => new Set());
  const list = reels.data?.reels || [];
  // forget reels that are gone
  useEffect(() => {
    setPicked((cur) => {
      const files = new Set(list.map((r) => r.file));
      const next = new Set([...cur].filter((f) => files.has(f)));
      return next.size === cur.size ? cur : next;
    });
  }, [reels.data]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!list.length) return null;

  const toggle = (file) => setPicked((cur) => {
    const next = new Set(cur);
    if (next.has(file)) next.delete(file); else next.add(file);
    return next;
  });
  const allPicked = picked.size === list.length;
  const stopSelecting = () => { setSelecting(false); setPicked(new Set()); };

  const del = async (r) => {
    if (!confirm(`Delete this reel?\n\n${r.name}`)) return;
    setDeleting(r.file);
    try {
      await api('/api/reels/delete', { method: 'POST', body: { file: r.file } });
      reels.reload();
    } catch (e) {
      alert(e.message);
    } finally {
      setDeleting(null);
    }
  };
  // the browser saves each file; with several it may ask once to allow multiple downloads
  const download = (r) => {
    const a = document.createElement('a');
    a.href = reelUrl(r.file);
    a.download = r.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };
  const downloadPicked = async () => {
    const chosen = list.filter((r) => picked.has(r.file));
    for (const r of chosen) {
      download(r);
      await new Promise((ok) => setTimeout(ok, 700));
    }
  };
  const delPicked = async () => {
    const files = [...picked];
    if (!files.length) return;
    if (!confirm(`Delete ${files.length} reel${files.length > 1 ? 's' : ''}? This cannot be undone.`)) return;
    setDeleting('many');
    const failed = [];
    for (const file of files) {
      try {
        await api('/api/reels/delete', { method: 'POST', body: { file } });
      } catch (e) {
        failed.push(`${file.split(/[\\/]/).pop()}: ${e.message}`);
      }
    }
    setDeleting(null);
    reels.reload();
    if (failed.length) alert(`Could not delete:\n${failed.join('\n')}`);
    else stopSelecting();
  };

  return (
    <div className="panel">
      <div className="reel-list-head">
        <h3>Reels made ({list.length})</h3>
        <span className="grow" />
        {selecting ? (
          <>
            <span className="muted small">{picked.size} selected</span>
            <button className="btn small-btn" onClick={() => setPicked(allPicked ? new Set() : new Set(list.map((r) => r.file)))}>
              {allPicked ? 'Select none' : 'Select all'}
            </button>
            <button className="btn small-btn" disabled={!picked.size} onClick={downloadPicked}>
              <Icon name="download" size={14} /> Download{picked.size ? ` (${picked.size})` : ''}
            </button>
            <button className="btn small-btn danger" disabled={!picked.size || deleting === 'many'} onClick={delPicked}>
              <Icon name="trash" size={14} /> {deleting === 'many' ? 'Deleting…' : `Delete${picked.size ? ` (${picked.size})` : ''}`}
            </button>
            <button className="btn small-btn" disabled={deleting === 'many'} onClick={stopSelecting}>Cancel</button>
          </>
        ) : (
          <button className="btn small-btn" onClick={() => setSelecting(true)}><Icon name="check" size={14} /> Select</button>
        )}
      </div>
      <div className="reel-grid">
        {list.map((r) => {
          const on = picked.has(r.file);
          return (
            <div key={r.file} className={`reel-card ${selecting && on ? 'picked' : ''}`}>
              <button className="reel-thumb" onClick={() => (selecting ? toggle(r.file) : onPreview({ file: r.file, music: r.music }))}
                title={selecting ? (on ? 'Unselect' : 'Select') : 'Preview'}>
                <video src={`${reelUrl(r.file)}#t=1`} preload="metadata" muted playsInline />
                {selecting
                  ? <span className={`reel-tick ${on ? 'on' : ''}`}>{on && <Icon name="check" size={18} />}</span>
                  : <span className="reel-play"><Icon name="play" size={22} /></span>}
              </button>
              <div className="reel-name" title={r.name}>{r.name.replace(/\.mp4$/i, '')}</div>
              <div className="muted small">{r.client} · {fmtBytes(r.size)}{r.music ? ` · ♫ ${r.music.title}` : ''}</div>
              {!selecting && (
                <div className="reel-buttons">
                  <button className="btn small-btn" onClick={() => onPreview({ file: r.file, music: r.music })}><Icon name="play" size={14} /> Preview</button>
                  <a className="btn small-btn" href={reelUrl(r.file)} download={r.name} title={r.music?.inVideo ? 'Download the video (with its song)' : 'Download the video (no sound)'}>
                    <Icon name="download" size={14} /> Download
                  </a>
                  <button className="btn small-btn danger" disabled={deleting === r.file} onClick={() => del(r)} title="Delete this reel">
                    <Icon name="trash" size={14} /> {deleting === r.file ? 'Deleting…' : 'Delete'}
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

