// Guest page behaviour (plain JavaScript, no libraries).
//  1. read the event and studio name; if this browser still has a session, go straight to its photos
//  2. name, phone and consent are checked (the server checks them again)
//  3. front camera (getUserMedia, facingMode "user"), take a selfie, change it or send;
//     or choose a photo from the phone's gallery
//  4. send it; the server answers with the numbers of the guest's photos and a session cookie
//     (HttpOnly: this script cannot read it)
//  5. gallery: thumbnails come PAGE at a time while scrolling; tap to select, download one photo
//     or all selected ones as a ZIP; share them on WhatsApp (phones that can share files, over
//     https), and send friends the event link on WhatsApp
// The camera only works on https or on localhost. If it cannot open, the phone's own camera
// app is offered instead (file input with capture="user").

(function () {
  'use strict';

  const slug = decodeURIComponent(location.pathname.split('/').filter(Boolean)[1] || '');
  const api = '/api/event/' + encodeURIComponent(slug);
  const MAX_SIDE = 1280; // the selfie is made no bigger than this: enough for a face, quick to send
  const PAGE = 30;       // thumbnails loaded at a time
  const SHARE_MAX = 10;  // photos shared on WhatsApp at a time: more is slow on a phone
  const RETRIES = 3;     // for a thumbnail on a slow network, before it asks for a tap
  let maxMb = 12;        // the server's own limit, from /api/event/<slug>

  const $ = (id) => document.getElementById(id);
  const steps = {
    form: $('step-form'), camera: $('step-camera'), done: $('step-done'),
    results: $('step-results'), none: $('step-none'),
  };
  let stream = null;        // the live camera
  let selfie = null;        // the photo to send (a Blob)
  let photos = [];          // numbers of the guest's photos, best match first
  let shown = 0;            // how many of them are in the grid
  const selected = new Set();

  function show(step) {
    Object.entries(steps).forEach(([name, el]) => { el.hidden = name !== step; });
    window.scrollTo(0, 0);
  }

  function showText(el, text) {
    el.textContent = text || '';
    el.hidden = !text;
  }

  const OFFLINE = 'No internet connection. Please try again.';

  // JSON from the server, or an Error with a message for the guest (and .status)
  async function call(path, options) {
    let res;
    try {
      res = await fetch(api + path, options);
    } catch (e) {
      throw new Error(OFFLINE);
    }
    const data = await res.json().catch(() => ({}));
    if (res.ok) return data;
    const err = new Error(typeof data.detail === 'string' ? data.detail : 'Something went wrong. Please try again.');
    err.status = res.status;
    throw err;
  }

  const online = () => { $('offline').hidden = navigator.onLine !== false; };
  window.addEventListener('online', online);
  window.addEventListener('offline', online);

  // ---------- 1. event, and a session from before ----------
  async function start() {
    online();
    try {
      const data = await call('');
      $('studio').textContent = data.studio;
      $('event-name').textContent = data.event;
      document.title = data.event + ' – ' + data.studio;
      maxMb = data.maxMb || maxMb;
      if (data.faceDays) $('face-days').textContent = data.faceDays;
      $('to-camera').disabled = false;
    } catch (e) {
      showText($('form-error'), e.status ? e.message : 'Please check your internet connection and reload.');
      $('to-camera').disabled = true;
      return;
    }
    try {
      const data = await call('/photos');
      if (data.photos.length) showResults(data.photos);
    } catch (e) { /* no session: the form is already there */ }
  }

  // ---------- 2. name, phone, consent ----------
  // the same rules as main.py (clean_phone)
  function cleanPhone(text) {
    const digits = text.replace(/[\s()./-]/g, '').replace(/^(\+91|0091|91(?=\d{10}$)|0)/, '');
    return /^[6-9][0-9]{9}$/.test(digits) ? digits : null;
  }

  function formProblem() {
    if (!/\p{L}/u.test($('name').value)) return ['name', 'Please enter your name.'];
    if (!cleanPhone($('phone').value)) return ['phone', 'Please enter a valid 10-digit mobile number.'];
    if (!$('consent').checked) return ['consent', 'Please tick the box that lets us use your selfie.'];
    return null;
  }

  $('form').addEventListener('submit', (e) => {
    e.preventDefault();
    const problem = formProblem();
    ['name', 'phone', 'consent'].forEach((id) => $(id).setAttribute('aria-invalid', String(!!problem && problem[0] === id)));
    showText($('form-error'), problem && problem[1]);
    if (problem) { $(problem[0]).focus(); return; }
    toCamera();
  });

  function toCamera() {
    show('camera');
    startCamera();
  }

  // ---------- 3. camera ----------
  async function startCamera() {
    resetShot();
    showText($('camera-error'), '');
    $('fallback').hidden = true;
    $('take').disabled = true;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      cameraFailed('This browser cannot open the camera here (it needs a secure https page).');
      return;
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 1280 } },
        audio: false,
      });
      // the guest went back, or chose a photo from the gallery, while it started
      if (steps.camera.hidden || selfie) { stopCamera(); return; }
      const video = $('video');
      video.srcObject = stream;
      await video.play().catch(() => {});
      $('take').disabled = false;
    } catch (err) {
      if (selfie) return; // a gallery photo was chosen meanwhile: the camera is not needed
      const why = {
        NotAllowedError: 'Camera access was blocked. Please allow the camera for this page and try again.',
        NotFoundError: 'No camera was found on this device.',
        NotReadableError: 'The camera is being used by another app. Close it and try again.',
      }[err && err.name];
      cameraFailed(why || 'The camera could not be opened.');
    }
  }

  function stopCamera() {
    if (stream) stream.getTracks().forEach((t) => t.stop());
    stream = null;
  }

  function cameraFailed(text) {
    stopCamera();
    showText($('camera-error'), text);
    $('fallback').hidden = false; // the phone's own camera app still works
    $('live-buttons').hidden = true;
  }

  function resetShot() {
    selfie = null;
    $('shot-note').hidden = true;
    $('shot').hidden = true;
    $('shot').removeAttribute('src');
    $('video').hidden = false;
    $('live-buttons').hidden = false;
    $('review-buttons').hidden = true;
    $('gallery-choice').hidden = false;
  }

  // a photo is ready: only "Change photo" and "Find my photos" are left
  function readyToSend() {
    stopCamera();
    showText($('camera-error'), '');
    $('video').hidden = true;
    $('live-buttons').hidden = true;
    $('fallback').hidden = true;
    $('gallery-choice').hidden = true;
    $('review-buttons').hidden = false;
  }

  // draw an image or the video on a canvas, no bigger than MAX_SIDE, and make a JPEG of it
  function toJpeg(source, width, height) {
    const scale = Math.min(1, MAX_SIDE / Math.max(width, height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    canvas.getContext('2d').drawImage(source, 0, 0, canvas.width, canvas.height);
    return new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9));
  }

  function review(blob) {
    selfie = blob;
    const url = URL.createObjectURL(blob);
    $('shot').onload = () => URL.revokeObjectURL(url);
    $('shot').src = url;
    $('shot').hidden = false;
    $('shot-note').hidden = true;
    readyToSend();
  }

  $('take').addEventListener('click', async () => {
    const video = $('video');
    if (!video.videoWidth) return;
    const blob = await toJpeg(video, video.videoWidth, video.videoHeight);
    if (blob) review(blob);
  });

  $('retake').addEventListener('click', startCamera); // camera and gallery are offered again
  $('choose').addEventListener('click', () => $('gallery').click());

  // a photo from the gallery, or from the phone's camera app (when the live camera cannot open). If this browser can open the
  // photo, it is made into a JPEG of at most MAX_SIDE. If not (e.g. HEIC), it is sent unchanged and
  // the server converts it.
  function usePhoto(e) {
    const file = e.target.files[0];
    if (!file) return;
    e.target.value = ''; // so choosing the same photo again is noticed too
    showText($('camera-error'), '');
    const sendAsIs = () => {
      if (file.size > maxMb * 1024 * 1024) {
        showText($('camera-error'), 'This photo is too large (more than ' + maxMb + ' MB). Please use another one.');
        return;
      }
      selfie = file;
      $('shot').hidden = true;
      $('shot-note').hidden = false;
      readyToSend();
    };
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = async () => {
      URL.revokeObjectURL(url);
      const blob = await toJpeg(img, img.naturalWidth, img.naturalHeight).catch(() => null);
      if (blob) review(blob); else sendAsIs();
    };
    img.onerror = () => { URL.revokeObjectURL(url); sendAsIs(); };
    img.src = url;
  }
  $('file').addEventListener('change', usePhoto);
  $('gallery').addEventListener('change', usePhoto);

  $('back').addEventListener('click', () => { stopCamera(); resetShot(); show('form'); });

  // ---------- 4. send ----------
  // XMLHttpRequest instead of fetch: it reports upload progress, so the bar shows the real state
  function upload(form, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', api + '/selfie');
      xhr.responseType = 'json';
      xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
      xhr.upload.onload = () => onProgress(1); // all sent: the server is now matching
      xhr.onload = () => {
        const data = xhr.response || {};
        if (xhr.status >= 200 && xhr.status < 300) { resolve(data); return; }
        reject(new Error(typeof data.detail === 'string' ? data.detail : 'Something went wrong. Please try again.'));
      };
      xhr.onerror = () => reject(new Error(OFFLINE + ' Your selfie is still here.'));
      xhr.ontimeout = () => reject(new Error('The network is slow and sending took too long. Please try again, your selfie is still here.'));
      xhr.timeout = 180000;
      xhr.send(form);
    });
  }

  function setProgress(fraction) {
    const pct = Math.round(fraction * 100);
    $('progress-bar').style.width = pct + '%';
    $('progress-text').textContent = 'Sending your selfie… ' + pct + '%';
  }

  // shown as soon as the selfie is fully sent, while the server matches
  function showFinding() {
    if (!steps.done.hidden) return;
    if ($('shot-note').hidden) $('done-selfie').src = URL.createObjectURL(selfie);
    else $('done-selfie').removeAttribute('src'); // a photo type this phone cannot show
    show('done');
  }

  $('send').addEventListener('click', async () => {
    if (!selfie) return;
    showText($('camera-error'), '');
    $('review-buttons').hidden = true;
    $('back').hidden = true;
    $('progress').hidden = false;
    setProgress(0);
    const form = new FormData();
    form.append('name', $('name').value);
    form.append('phone', $('phone').value);
    form.append('consent', $('consent').checked ? 'true' : 'false');
    form.append('marketing', $('marketing').checked ? 'true' : 'false');
    form.append('selfie', selfie, 'selfie.jpg');
    try {
      const data = await upload(form, (fraction) => {
        setProgress(fraction);
        if (fraction >= 1) showFinding();
      });
      selfie = null;
      if (data.photos.length) showResults(data.photos); else show('none');
    } catch (e) {
      show('camera');                       // e.g. no face found: back to the selfie, with the reason
      showText($('camera-error'), e.message);
      $('review-buttons').hidden = false;   // Retake, or send again if it was the connection
    } finally {
      $('progress').hidden = true;
      $('back').hidden = false;
    }
  });

  // ---------- 5. gallery ----------
  const many = (n) => n + (n === 1 ? ' photo' : ' photos');

  function updateCount() {
    const n = selected.size;
    $('selected-count').textContent = n + ' of ' + photos.length + ' selected';
    $('select-all').textContent = n === photos.length ? 'Select none' : 'Select all';
    $('download').disabled = n === 0;
    $('download').textContent = n === 0 ? 'Select photos to download'
      : n === 1 ? 'Download 1 photo' : 'Download ' + n + ' photos (ZIP)';
    $('share').disabled = n === 0;
    $('share').textContent = n > SHARE_MAX ? 'Share the first ' + SHARE_MAX + ' on WhatsApp'
      : n > 1 ? 'Share ' + n + ' photos on WhatsApp' : 'Share on WhatsApp';
    showText($('results-notice'), '');
  }

  // a thumbnail that does not arrive is asked for again after 1, 2 and 4 seconds, then with a tap
  function loadThumb(img, tile, id) {
    let tries = 0;
    const src = api + '/photos/' + id + '/thumb';
    img.addEventListener('load', () => tile.classList.remove('failed'));
    img.addEventListener('error', () => {
      if (tries < RETRIES) {
        tries += 1;
        setTimeout(() => { img.src = src + '?try=' + tries; }, 500 * 2 ** tries);
      } else tile.classList.add('failed');
    });
    tile.querySelector('.again').addEventListener('click', (e) => {
      e.preventDefault();
      tries = 0;
      tile.classList.remove('failed');
      img.src = src + '?try=' + Date.now();
    });
    img.src = src;
  }

  function addTile(id, number) {
    const tile = document.createElement('div');
    tile.className = 'pick';
    const label = document.createElement('label');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = selected.has(id);
    box.dataset.id = id;
    box.setAttribute('aria-label', 'Photo ' + number);
    box.addEventListener('change', () => {
      if (box.checked) selected.add(id); else selected.delete(id);
      updateCount();
    });
    const tick = document.createElement('span');
    tick.className = 'tick';
    const img = document.createElement('img');
    img.alt = '';
    img.decoding = 'async';
    label.append(box, tick, img); // tick and img after the box: the CSS styles them by its state
    const again = document.createElement('button');
    again.type = 'button';
    again.className = 'again';
    again.textContent = 'Tap to load';
    const one = document.createElement('a');
    one.className = 'one';
    one.href = api + '/photos/' + id + '/download';
    one.setAttribute('aria-label', 'Download photo ' + number);
    one.textContent = '\u2193';
    tile.append(label, again, one);
    $('grid').append(tile);
    loadThumb(img, tile, id);
  }

  function showMore() {
    photos.slice(shown, shown + PAGE).forEach((id, i) => addTile(id, shown + i + 1));
    shown = Math.min(photos.length, shown + PAGE);
    $('more').hidden = shown >= photos.length;
    $('more').textContent = 'Show more photos (' + (photos.length - shown) + ')';
  }

  // the next page loads by itself when its button comes near the screen; the button also works
  $('more').addEventListener('click', showMore);
  if ('IntersectionObserver' in window) {
    const near = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting) || $('more').hidden) return;
      showMore();
      near.unobserve($('more')); // observed again: still near the screen means one more page
      near.observe($('more'));
    }, { rootMargin: '300px' });
    near.observe($('more'));
  }

  function showResults(ids) {
    photos = ids;
    shown = 0;
    selected.clear();
    $('grid').replaceChildren();
    $('results-title').textContent = 'We found ' + many(photos.length) + ' of you';
    showText($('results-error'), '');
    show('results');
    setInvite();
    showMore();
    updateCount();
  }

  $('select-all').addEventListener('click', () => {
    const all = selected.size === photos.length;
    selected.clear();
    if (!all) photos.forEach((id) => selected.add(id)); // also the ones not loaded yet
    $('grid').querySelectorAll('input').forEach((box) => { box.checked = !all; });
    updateCount();
  });

  const size = (bytes) => (bytes < 1048576 ? Math.max(1, Math.round(bytes / 1024)) + ' KB'
    : bytes < 1073741824 ? (bytes / 1048576).toFixed(1) + ' MB' : (bytes / 1073741824).toFixed(1) + ' GB');

  $('download').addEventListener('click', async () => {
    const button = $('download');
    const ids = photos.filter((id) => selected.has(id));
    button.disabled = true;
    button.textContent = 'Preparing…';
    showText($('results-error'), '');
    let notice = '';
    try {
      const info = await call('/selection', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ photos: ids }),
      });
      const there = info.selected - info.missing;
      if (!there) throw new Error('These photos are not available right now. Please ask the studio.');
      notice = 'Downloading ' + many(there) + ', ' + size(info.bytes) + '. Keep this page open.'
        + (info.missing ? ' ' + many(info.missing) + ' not available right now.' : '');
      // the answer is a file, so the phone downloads it and this page stays
      location.href = ids.length === 1 ? api + '/photos/' + ids[0] + '/download' : api + '/download.zip';
    } catch (e) {
      if (e.status === 401) { ended(e.message); return; }
      showText($('results-error'), e.message);
    } finally {
      updateCount();
      showText($('results-notice'), notice);
    }
  });

  // ---------- WhatsApp ----------
  // the phone's share sheet (WhatsApp is in it) with the 1600 px copies of the selected photos.
  // Only phones that can share files, and only over https: elsewhere the button stays hidden.
  const canShareFiles = () => {
    try {
      return window.isSecureContext && !!navigator.canShare
        && navigator.canShare({ files: [new File([''], 'x.jpg', { type: 'image/jpeg' })] });
    } catch (e) { return false; }
  };
  $('share').hidden = !canShareFiles();

  $('share').addEventListener('click', async () => {
    const button = $('share');
    const ids = photos.filter((id) => selected.has(id)).slice(0, SHARE_MAX);
    button.disabled = true;
    showText($('results-error'), '');
    try {
      const files = [];
      for (const [i, id] of ids.entries()) {
        button.textContent = 'Getting photo ' + (i + 1) + ' of ' + ids.length + '…';
        let res;
        try { res = await fetch(api + '/photos/' + id + '/share'); } catch (e) { throw new Error(OFFLINE); }
        if (res.status === 401) { ended('Please take your selfie again.'); return; }
        if (!res.ok) continue; // not available right now: share the others
        const blob = await res.blob();
        files.push(new File([blob], 'photo-' + id + '.jpg', { type: blob.type || 'image/jpeg' }));
      }
      if (!files.length) throw new Error('These photos are not available right now. Please ask the studio.');
      await navigator.share({ files, text: $('event-name').textContent });
    } catch (e) {
      if (e.name !== 'AbortError') showText($('results-error'), e.message || 'Could not share. Please download instead.');
    } finally {
      updateCount();
    }
  });

  // friends at the same event: the event page, sent as a WhatsApp message (works on any phone)
  function setInvite() {
    const name = $('event-name').textContent.trim();
    const text = 'Find your photos from ' + (name || 'the event') + ': take a selfie here ' + location.origin + '/event/' + encodeURIComponent(slug);
    $('invite').href = 'https://wa.me/?text=' + encodeURIComponent(text);
  }
  $('invite').addEventListener('click', setInvite); // the event name is known by then

  function ended(message) {
    photos = [];
    selected.clear();
    $('grid').replaceChildren();
    show('form');
    showText($('form-error'), message);
  }

  // name and phone are empty after a reload: then the form comes first
  const another = () => { resetShot(); if (formProblem()) show('form'); else toCamera(); };
  $('try-again').addEventListener('click', another);
  $('new-selfie').addEventListener('click', another);

  $('end').addEventListener('click', async () => {
    try {
      await call('/end', { method: 'POST' });
      $('form').reset();
      ended('');
    } catch (e) { showText($('results-error'), e.message); }
  });

  window.addEventListener('pagehide', stopCamera);
  start();
})();
