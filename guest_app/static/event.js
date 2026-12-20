// Guest page behaviour (plain JavaScript, no libraries).
//  1. read the event name and studio name from /api/event/<slug>
//  2. consent: the "Open camera" button stays disabled until the box is ticked (no name or phone asked)
//  3. front camera (getUserMedia, facingMode "user"), take a selfie, retake or send;
//     or "Upload from gallery": pick a photo the phone already has
//  4. send the consent and the selfie to /api/event/<slug>/selfie, "finding your photos" while
//     the server compares the face with the library
//  5. the matching photos as a grid: tap to tick, Save sends the selection
// The camera only works on https or on localhost. If it cannot open, the phone's own camera
// app is offered instead (file input with capture="user").

(function () {
  'use strict';

  const slug = decodeURIComponent(location.pathname.split('/').filter(Boolean)[1] || '');
  const api = '/api/event/' + encodeURIComponent(slug);
  const MAX_SIDE = 1280; // the selfie is made no bigger than this: enough for a face, quick to send
  const MAX_MB = 25;     // same limit as the server (SELFIE_MAX_MB): for photos sent unchanged

  const $ = (id) => document.getElementById(id);
  const steps = {
    form: $('step-form'), camera: $('step-camera'), done: $('step-done'),
    results: $('step-results'), none: $('step-none'), saved: $('step-saved'),
  };
  let stream = null;   // the live camera
  let selfie = null;   // the photo to send (a Blob)
  let token = null;    // this guest's access key, from the server
  let source = 'camera'; // where the selfie came from: 'camera' or 'gallery' (Retake does the same again)

  function show(step) {
    Object.entries(steps).forEach(([name, el]) => { el.hidden = name !== step; });
    window.scrollTo(0, 0);
  }

  function showError(el, text) {
    el.textContent = text || '';
    el.hidden = !text;
  }

  // ---------- 1. event and studio name ----------
  fetch(api)
    .then((res) => res.json().then((data) => ({ ok: res.ok, data })))
    .then(({ ok, data }) => {
      if (!ok) throw new Error(data.detail || 'We could not find this event.');
      $('studio').textContent = data.studio;
      $('event-name').textContent = data.event;
      document.title = data.event + ' – ' + data.studio;
    })
    .catch((e) => {
      showError($('form-error'), e.message || 'Please check your internet connection and reload.');
      $('to-camera').disabled = true;
      $('to-gallery').disabled = true;
      $('consent').disabled = true;
    });

  // ---------- 2. consent ----------
  $('consent').addEventListener('change', () => {
    $('to-camera').disabled = !$('consent').checked;
    $('to-gallery').disabled = !$('consent').checked;
  });

  // gallery: the file picker must be opened straight from a tap, so these call click() directly
  $('to-gallery').addEventListener('click', () => {
    if (!$('consent').checked) { showError($('form-error'), 'Please tick the consent box first.'); return; }
    $('gallery').value = '';
    $('gallery').click();
  });
  $('gallery-instead').addEventListener('click', () => { $('gallery').value = ''; $('gallery').click(); });

  $('form').addEventListener('submit', (e) => {
    e.preventDefault();
    if (!$('consent').checked) { showError($('form-error'), 'Please tick the consent box first.'); return; }
    showError($('form-error'), '');
    show('camera');
    startCamera();
  });

  // ---------- 3. camera ----------
  async function startCamera() {
    source = 'camera';
    resetShot();
    showError($('camera-error'), '');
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
      const video = $('video');
      video.srcObject = stream;
      await video.play().catch(() => {});
      $('take').disabled = false;
    } catch (err) {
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
    showError($('camera-error'), text);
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
    $('video').hidden = true;
    $('live-buttons').hidden = true;
    $('review-buttons').hidden = false;
    $('retake').textContent = source === 'gallery' ? 'Choose another' : 'Retake';
  }

  $('take').addEventListener('click', async () => {
    const video = $('video');
    if (!video.videoWidth) return;
    const blob = await toJpeg(video, video.videoWidth, video.videoHeight);
    stopCamera();
    if (blob) review(blob);
  });

  $('retake').addEventListener('click', () => {
    if (source === 'gallery') { $('gallery').value = ''; $('gallery').click(); }
    else if ($('fallback').hidden) startCamera();
    else { resetShot(); $('live-buttons').hidden = true; $('file').value = ''; }
  });

  // a photo file (gallery, or the phone's camera app). If this browser can open it, it is made into
  // a JPEG of at most MAX_SIDE (quick to send). If not (e.g. iPhone HEIC on Android), the file is
  // sent unchanged and the server converts it: every common photo type works.
  function loadFile(file) {
    if (!file) return;
    showError($('camera-error'), '');
    const sendAsIs = () => {
      if (file.size > MAX_MB * 1024 * 1024) {
        showError($('camera-error'), 'This photo is too large (more than ' + MAX_MB + ' MB). Please choose another one.');
        return;
      }
      selfie = file;
      $('shot').hidden = true;
      $('video').hidden = true;
      $('shot-note').hidden = false;
      $('live-buttons').hidden = true;
      $('review-buttons').hidden = false;
      $('retake').textContent = source === 'gallery' ? 'Choose another' : 'Retake';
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

  // the phone's camera app (fallback when the live camera cannot open)
  $('file').addEventListener('change', () => loadFile($('file').files[0]));

  // a photo from the gallery: show it on the selfie screen, ready to send
  $('gallery').addEventListener('change', () => {
    const file = $('gallery').files[0];
    if (!file) return;
    stopCamera();
    source = 'gallery';
    show('camera');
    resetShot();
    $('live-buttons').hidden = true;
    $('fallback').hidden = true;
    showError($('camera-error'), '');
    loadFile(file);
  });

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
        const detail = Array.isArray(data.detail) ? 'Please check the form and try again.' : data.detail;
        reject(new Error(detail || 'Something went wrong. Please try again.'));
      };
      xhr.onerror = () => reject(new Error('No internet connection. Please try again.'));
      xhr.ontimeout = () => reject(new Error('Sending took too long. Please try again.'));
      xhr.timeout = 60000;
      xhr.send(form);
    });
  }

  function setProgress(fraction) {
    const pct = Math.round(fraction * 100);
    $('progress-bar').style.width = pct + '%';
    $('progress-text').textContent = pct < 100 ? 'Sending your selfie… ' + pct + '%' : 'Saving your selfie…';
  }

  // the status line under "We got your selfie". Step 3 will call this with the server's real progress.
  function setStatus(text, busy) {
    const el = $('status');
    el.textContent = text;
    if (busy) {
      const dots = document.createElement('span');
      dots.className = 'dots';
      el.appendChild(dots);
    }
  }

  // "finding your photos": shown as soon as the selfie is fully sent, while the server matches
  function showFinding() {
    if (!steps.done.hidden) return;
    if ($('shot-note').hidden) $('done-selfie').src = URL.createObjectURL(selfie);
    else $('done-selfie').removeAttribute('src'); // a photo type this phone cannot show
    setStatus('Finding your photos', true);
    show('done');
  }

  $('send').addEventListener('click', async () => {
    if (!selfie) return;
    showError($('camera-error'), '');
    $('review-buttons').hidden = true;
    $('back').hidden = true;
    $('progress').hidden = false;
    setProgress(0);
    const form = new FormData();
    form.append('consent', 'true');
    form.append('selfie', selfie, 'selfie.jpg');
    try {
      const data = await upload(form, (fraction) => {
        setProgress(fraction);
        if (fraction >= 1) showFinding();
      });
      token = data.token;
      showResults(data.photos || []);
    } catch (e) {
      show('camera');                       // e.g. no face found: back to the selfie, with the reason
      showError($('camera-error'), e.message);
      $('review-buttons').hidden = false;   // Retake, or Send again if it was the connection
    } finally {
      $('progress').hidden = true;
      $('back').hidden = false;
    }
  });

  // ---------- 5. results ----------
  function updateCount() {
    const boxes = [...$('grid').querySelectorAll('input')];
    const n = boxes.filter((b) => b.checked).length;
    $('selected-count').textContent = n + ' of ' + boxes.length + ' selected';
    $('select-all').textContent = n === boxes.length ? 'Select none' : 'Select all';
    $('save').disabled = n === 0;
  }

  function showResults(photos) {
    if (!photos.length) { show('none'); return; }
    $('results-title').textContent = photos.length === 1
      ? 'We found 1 photo of you' : 'We found ' + photos.length + ' photos of you';
    const grid = $('grid');
    grid.replaceChildren();
    photos.forEach((p, i) => {
      const label = document.createElement('label');
      label.className = 'pick';
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.value = p.id;
      box.setAttribute('aria-label', 'Photo ' + (i + 1));
      box.addEventListener('change', updateCount);
      const tick = document.createElement('span');
      tick.className = 'tick';
      const img = document.createElement('img');
      img.loading = 'lazy';
      img.alt = '';
      img.src = p.url;
      label.append(box, tick, img);  // tick and img after the box: the CSS styles them by its state
      grid.append(label);
    });
    showError($('results-error'), '');
    updateCount();
    show('results');
  }

  $('select-all').addEventListener('click', () => {
    const boxes = [...$('grid').querySelectorAll('input')];
    const all = boxes.every((b) => b.checked);
    boxes.forEach((b) => { b.checked = !all; });
    updateCount();
  });

  $('save').addEventListener('click', async () => {
    const ids = [...$('grid').querySelectorAll('input:checked')].map((b) => Number(b.value));
    const button = $('save');
    button.disabled = true;
    button.textContent = 'Saving…';
    showError($('results-error'), '');
    try {
      const res = await fetch('/api/guest/' + encodeURIComponent(token) + '/selection', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ photo_ids: ids }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || 'Could not save. Please try again.');
      $('saved-title').textContent = 'Saved ' + data.selected + (data.selected === 1 ? ' photo' : ' photos') + '!';
      show('saved');
    } catch (e) {
      showError($('results-error'), e.message === 'Failed to fetch' ? 'No internet connection. Please try again.' : e.message);
    } finally {
      button.textContent = 'Save my selection';
      updateCount();
    }
  });

  $('change').addEventListener('click', () => show('results'));
  $('try-again').addEventListener('click', () => { show('camera'); startCamera(); });

  window.addEventListener('pagehide', stopCamera);
})();
