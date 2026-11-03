/* Video Annotator
 * - Open a folder -> list videos -> pick one -> mark event start/end -> export CSV
 * - CSV line format: {video_name},{start_at},{end_at}   e.g. video.mp4,00:00:10,00:01:00
 * Annotations are auto-saved to localStorage per folder name, so a reload keeps them.
 */
(() => {
  'use strict';

  const VIDEO_EXT = /\.(mp4|m4v|webm|mov|ogv|ogg|mkv|avi|mpg|mpeg|3gp)$/i;
  const FRAME = 1 / 30; // frame-step size (seconds); browsers don't expose real fps
  const RATES = [0.25, 0.5, 1, 2, 4, 8, 16];

  // ---------- state ----------
  const state = {
    folder: '',            // folder name (used as storage key)
    videos: [],            // [{ name, getFile: () => Promise<File> }]
    current: -1,           // index into videos
    objectUrl: null,
    annotations: {},       // { videoName: [{ start, end }] }
    pendingStart: null,    // seconds, or null
  };

  // ---------- DOM ----------
  const $ = (id) => document.getElementById(id);
  const video = $('video');
  const timeline = $('timeline');
  const el = {
    list: $('videoList'), filter: $('filter'), folderName: $('folderName'), videoCount: $('videoCount'),
    title: $('videoTitle'), placeholder: $('placeholder'),
    cur: $('curTime'), dur: $('durTime'),
    tlEvents: $('tlEvents'), tlPending: $('tlPending'), tlProgress: $('tlProgress'),
    tlHandle: $('tlHandle'), tlHover: $('tlHover'),
    play: $('btnPlay'), speeds: $('speeds'),
    pendingInfo: $('pendingInfo'), eventBody: $('eventBody'), eventCount: $('eventCount'),
    millis: $('chkMillis'), toast: $('toast'),
  };

  // ---------- time helpers ----------
  const pad = (n, w = 2) => String(n).padStart(w, '0');

  function fmt(sec, millis = true) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    let totalMs = Math.round(sec * 1000);
    if (!millis) totalMs = Math.round(sec) * 1000;
    const h = Math.floor(totalMs / 3600000);
    const m = Math.floor((totalMs % 3600000) / 60000);
    const s = Math.floor((totalMs % 60000) / 1000);
    const ms = totalMs % 1000;
    return `${pad(h)}:${pad(m)}:${pad(s)}` + (millis ? `.${pad(ms, 3)}` : '');
  }

  /** Accepts "HH:MM:SS(.mmm)", "MM:SS(.mmm)" or plain seconds. Returns NaN if invalid. */
  function parseTime(str) {
    str = String(str).trim();
    if (!str) return NaN;
    if (/^\d+(\.\d+)?$/.test(str)) return parseFloat(str);
    const parts = str.split(':');
    if (parts.length < 2 || parts.length > 3) return NaN;
    if (!parts.every((p) => /^\d+(\.\d+)?$/.test(p))) return NaN;
    return parts.reduce((acc, p) => acc * 60 + parseFloat(p), 0);
  }

  // ---------- persistence ----------
  const storageKey = () => `video-annotator:${state.folder}`;

  function save() {
    if (!state.folder) return;
    try { localStorage.setItem(storageKey(), JSON.stringify(state.annotations)); } catch { /* ignore */ }
  }

  function load() {
    try { state.annotations = JSON.parse(localStorage.getItem(storageKey())) || {}; }
    catch { state.annotations = {}; }
  }

  // ---------- toast ----------
  let toastTimer;
  function toast(msg) {
    el.toast.textContent = msg;
    el.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (el.toast.hidden = true), 2200);
  }

  // ---------- folder loading ----------
  async function openFolder() {
    if (window.showDirectoryPicker) {
      try {
        const dir = await window.showDirectoryPicker({ mode: 'read' });
        const videos = [];
        await walkDir(dir, '', videos);
        setVideos(dir.name, videos);
        return;
      } catch (err) {
        if (err.name === 'AbortError') return;
        console.warn('showDirectoryPicker failed, falling back to <input>', err);
      }
    }
    $('folderInput').click();
  }

  async function walkDir(dirHandle, prefix, out) {
    for await (const [name, handle] of dirHandle.entries()) {
      if (name.startsWith('.')) continue;
      const rel = prefix ? `${prefix}/${name}` : name;
      if (handle.kind === 'directory') await walkDir(handle, rel, out);
      else if (VIDEO_EXT.test(name)) out.push({ name: rel, getFile: () => handle.getFile() });
    }
  }

  $('folderInput').addEventListener('change', (e) => {
    const files = [...e.target.files];
    if (!files.length) return;
    const root = (files[0].webkitRelativePath || '').split('/')[0] || 'folder';
    const videos = files
      .filter((f) => VIDEO_EXT.test(f.name))
      .map((f) => {
        // strip the root folder from the relative path
        const rel = (f.webkitRelativePath || f.name).split('/').slice(1).join('/') || f.name;
        return { name: rel, getFile: async () => f };
      });
    setVideos(root, videos);
    e.target.value = '';
  });

  function setVideos(folderName, videos) {
    videos.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    state.folder = folderName;
    state.videos = videos;
    state.current = -1;
    state.pendingStart = null;
    load();
    el.folderName.textContent = folderName;
    el.folderName.title = folderName;
    el.videoCount.textContent = `${videos.length} video${videos.length === 1 ? '' : 's'}`;
    unloadVideo();
    renderList();
    renderEvents();
    if (!videos.length) toast('No video files found in that folder');
    else selectVideo(0);
  }

  // ---------- video list ----------
  function renderList() {
    const q = el.filter.value.trim().toLowerCase();
    el.list.innerHTML = '';
    state.videos.forEach((v, i) => {
      if (q && !v.name.toLowerCase().includes(q)) return;
      const li = document.createElement('li');
      li.className = i === state.current ? 'selected' : '';
      li.title = v.name;
      const name = document.createElement('span');
      name.textContent = v.name;
      li.appendChild(name);
      const n = (state.annotations[v.name] || []).length;
      if (n) {
        const b = document.createElement('span');
        b.className = 'badge';
        b.textContent = n;
        li.appendChild(b);
      }
      li.addEventListener('click', () => selectVideo(i));
      el.list.appendChild(li);
    });
    el.list.querySelector('.selected')?.scrollIntoView({ block: 'nearest' });
  }
  el.filter.addEventListener('input', renderList);

  function unloadVideo() {
    video.pause();
    video.removeAttribute('src');
    video.load();
    if (state.objectUrl) URL.revokeObjectURL(state.objectUrl);
    state.objectUrl = null;
    el.placeholder.hidden = false;
    el.placeholder.textContent = state.videos.length ? 'Pick a video from the list' : 'Open a folder, then pick a video';
    el.title.textContent = 'Select a video from the list';
    updateTime();
  }

  async function selectVideo(i) {
    if (i < 0 || i >= state.videos.length) return;
    if (state.pendingStart !== null && i !== state.current) {
      state.pendingStart = null;
      toast('Pending start discarded');
    }
    const rate = video.playbackRate;
    unloadVideo();
    state.current = i;
    const v = state.videos[i];
    el.title.textContent = v.name;
    renderList();
    renderEvents();
    try {
      const file = await v.getFile();
      if (state.current !== i) return; // user clicked another one meanwhile
      state.objectUrl = URL.createObjectURL(file);
      video.src = state.objectUrl;
      video.playbackRate = rate;
      el.placeholder.hidden = true;
    } catch (err) {
      console.error(err);
      toast(`Cannot open ${v.name}`);
    }
  }

  video.addEventListener('error', () => {
    if (!video.getAttribute('src')) return;
    el.placeholder.hidden = false;
    el.placeholder.textContent = 'This browser cannot play this file (codec/container not supported)';
  });

  // ---------- playback controls ----------
  function togglePlay() {
    if (!video.src) return;
    video.paused ? video.play() : video.pause();
  }
  function seek(t) {
    if (!video.src || !isFinite(video.duration)) return;
    video.currentTime = Math.max(0, Math.min(video.duration, t));
    updateTime();
  }
  function setRate(r) {
    video.playbackRate = r;
    video.defaultPlaybackRate = r;
    el.speeds.querySelectorAll('button').forEach((b) =>
      b.classList.toggle('active', parseFloat(b.dataset.rate) === r));
  }
  function stepRate(dir) {
    const idx = RATES.findIndex((r) => r >= video.playbackRate);
    const next = RATES[Math.max(0, Math.min(RATES.length - 1, (idx === -1 ? RATES.length - 1 : idx) + dir))];
    setRate(next);
    toast(`Speed ${next}×`);
  }

  el.play.addEventListener('click', togglePlay);
  video.addEventListener('click', togglePlay);
  video.addEventListener('play', () => (el.play.textContent = '❚❚'));
  video.addEventListener('pause', () => (el.play.textContent = '▶'));
  video.addEventListener('ratechange', () => {
    el.speeds.querySelectorAll('button').forEach((b) =>
      b.classList.toggle('active', parseFloat(b.dataset.rate) === video.playbackRate));
  });

  document.querySelectorAll('[data-skip]').forEach((b) =>
    b.addEventListener('click', () => seek(video.currentTime + parseFloat(b.dataset.skip))));
  document.querySelectorAll('[data-frame]').forEach((b) =>
    b.addEventListener('click', () => { video.pause(); seek(video.currentTime + FRAME * parseFloat(b.dataset.frame)); }));
  el.speeds.querySelectorAll('button').forEach((b) =>
    b.addEventListener('click', () => setRate(parseFloat(b.dataset.rate))));

  // ---------- timeline (click + drag to seek) ----------
  const pct = (t) => (video.duration ? (t / video.duration) * 100 : 0);
  const timeAtX = (clientX) => {
    const r = timeline.getBoundingClientRect();
    const f = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
    return f * (video.duration || 0);
  };

  let dragging = false;
  let wasPlaying = false;
  timeline.addEventListener('pointerdown', (e) => {
    if (!video.src || !isFinite(video.duration)) return;
    dragging = true;
    wasPlaying = !video.paused;
    video.pause();
    timeline.setPointerCapture(e.pointerId);
    seek(timeAtX(e.clientX));
  });
  timeline.addEventListener('pointermove', (e) => {
    if (!isFinite(video.duration)) return;
    const t = timeAtX(e.clientX);
    el.tlHover.hidden = false;
    el.tlHover.style.left = `${pct(t)}%`;
    el.tlHover.textContent = fmt(t);
    if (dragging) seek(t);
  });
  const endDrag = () => {
    if (!dragging) return;
    dragging = false;
    if (wasPlaying) video.play();
  };
  timeline.addEventListener('pointerup', endDrag);
  timeline.addEventListener('pointercancel', endDrag);
  timeline.addEventListener('pointerleave', () => { if (!dragging) el.tlHover.hidden = true; });

  function updateTime() {
    const t = video.currentTime || 0;
    const d = isFinite(video.duration) ? video.duration : 0;
    el.cur.textContent = fmt(t);
    el.dur.textContent = fmt(d);
    el.tlHandle.style.left = `${pct(t)}%`;
    el.tlProgress.style.width = `${pct(t)}%`;
    renderPending();
    highlightActive(t);
  }
  video.addEventListener('timeupdate', updateTime);
  video.addEventListener('seeked', updateTime);
  video.addEventListener('loadedmetadata', () => { updateTime(); renderTimelineEvents(); });
  // smoother handle movement than timeupdate (~4Hz) alone
  (function tick() {
    if (!video.paused && !dragging) updateTime();
    requestAnimationFrame(tick);
  })();

  // ---------- annotations ----------
  const currentName = () => state.videos[state.current]?.name;
  const currentEvents = () => {
    const name = currentName();
    if (!name) return [];
    return (state.annotations[name] ||= []);
  };

  function markStart() {
    if (!video.src) return toast('Load a video first');
    state.pendingStart = video.currentTime;
    renderPending();
    toast(`Start @ ${fmt(state.pendingStart)}`);
  }

  function markEnd() {
    if (!video.src) return toast('Load a video first');
    if (state.pendingStart === null) return toast('Mark a start first');
    let start = state.pendingStart;
    let end = video.currentTime;
    if (end < start) [start, end] = [end, start];
    if (end - start < 0.001) return toast('End must differ from start');
    currentEvents().push({ start, end });
    sortEvents();
    state.pendingStart = null;
    save();
    renderEvents();
    renderList();
    toast(`Event ${fmt(start)} → ${fmt(end)} added`);
  }

  function cancelPending() {
    if (state.pendingStart === null) return;
    state.pendingStart = null;
    renderPending();
    toast('Pending start discarded');
  }

  function sortEvents() {
    currentEvents().sort((a, b) => a.start - b.start || a.end - b.end);
  }

  $('btnStart').addEventListener('click', markStart);
  $('btnEnd').addEventListener('click', markEnd);
  $('btnCancel').addEventListener('click', cancelPending);

  function renderPending() {
    const p = state.pendingStart;
    if (p === null) {
      el.tlPending.hidden = true;
      el.pendingInfo.textContent = 'No open event';
      el.pendingInfo.classList.remove('open');
      return;
    }
    const t = video.currentTime;
    const a = Math.min(p, t), b = Math.max(p, t);
    el.tlPending.hidden = false;
    el.tlPending.style.left = `${pct(a)}%`;
    el.tlPending.style.width = `${pct(b) - pct(a)}%`;
    el.pendingInfo.textContent = `Open: ${fmt(p)} → …`;
    el.pendingInfo.classList.add('open');
  }

  function renderTimelineEvents() {
    el.tlEvents.innerHTML = '';
    currentEvents().forEach((ev, i) => {
      const d = document.createElement('div');
      d.className = 'tl-ev';
      d.dataset.idx = i;
      d.style.left = `${pct(ev.start)}%`;
      d.style.width = `${pct(ev.end) - pct(ev.start)}%`;
      d.title = `#${i + 1}  ${fmt(ev.start)} → ${fmt(ev.end)}`;
      el.tlEvents.appendChild(d);
    });
    highlightActive(video.currentTime);
  }

  function highlightActive(t) {
    const evs = currentEvents();
    el.tlEvents.querySelectorAll('.tl-ev').forEach((d) => {
      const ev = evs[d.dataset.idx];
      d.classList.toggle('active', !!ev && t >= ev.start && t <= ev.end);
    });
    el.eventBody.querySelectorAll('tr').forEach((tr) => {
      const ev = evs[tr.dataset.idx];
      tr.classList.toggle('active', !!ev && t >= ev.start && t <= ev.end);
    });
  }

  function renderEvents() {
    const evs = currentEvents();
    el.eventBody.innerHTML = '';
    el.eventCount.textContent = currentName() ? `${evs.length}` : '';
    evs.forEach((ev, i) => {
      const tr = document.createElement('tr');
      tr.dataset.idx = i;
      tr.innerHTML = `
        <td>${i + 1}</td>
        <td><input class="t" data-k="start" value="${fmt(ev.start)}" /></td>
        <td><input class="t" data-k="end" value="${fmt(ev.end)}" /></td>
        <td class="row-btns">
          <button data-a="go" title="Jump to start">▶</button>
          <button data-a="setStart" title="Set start to current time">⇤</button>
          <button data-a="setEnd" title="Set end to current time">⇥</button>
          <button data-a="del" title="Delete">✕</button>
        </td>`;
      tr.querySelectorAll('input.t').forEach((inp) => {
        inp.addEventListener('change', () => {
          const v = parseTime(inp.value);
          if (isNaN(v)) { inp.classList.add('bad'); return toast('Invalid time'); }
          updateEvent(ev, inp.dataset.k, v);
        });
        inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') inp.blur(); });
      });
      tr.querySelector('[data-a=go]').addEventListener('click', () => seek(ev.start));
      tr.querySelector('[data-a=setStart]').addEventListener('click', () => updateEvent(ev, 'start', video.currentTime));
      tr.querySelector('[data-a=setEnd]').addEventListener('click', () => updateEvent(ev, 'end', video.currentTime));
      tr.querySelector('[data-a=del]').addEventListener('click', () => {
        evs.splice(evs.indexOf(ev), 1);
        save(); renderEvents(); renderList();
      });
      el.eventBody.appendChild(tr);
    });
    renderTimelineEvents();
  }

  function updateEvent(ev, key, value) {
    if (isFinite(video.duration)) value = Math.min(value, video.duration);
    ev[key] = Math.max(0, value);
    if (ev.end < ev.start) [ev.start, ev.end] = [ev.end, ev.start];
    sortEvents();
    save();
    renderEvents();
  }

  // ---------- CSV export / import ----------
  // Video names are always double-quoted; embedded quotes are escaped as "".
  const csvField = (s) => `"${s.replace(/"/g, '""')}"`;

  function exportCsv() {
    const millis = el.millis.checked;
    const lines = [];
    const names = Object.keys(state.annotations).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    for (const name of names) {
      const evs = [...state.annotations[name]].sort((a, b) => a.start - b.start);
      for (const ev of evs) lines.push(`${csvField(name)},${fmt(ev.start, millis)},${fmt(ev.end, millis)}`);
    }
    if (!lines.length) return toast('No events to export');
    const header = '"video_name","beg_at","end_at"';
    const blob = new Blob([[header, ...lines].join('\n') + '\n'], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${state.folder || 'annotations'}_events.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    toast(`Exported ${lines.length} event${lines.length === 1 ? '' : 's'}`);
  }

  function parseCsvLine(line) {
    const out = [];
    let cur = '', q = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (q) {
        if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
        else if (c === '"') q = false;
        else cur += c;
      } else if (c === '"') q = true;
      else if (c === ',') { out.push(cur); cur = ''; }
      else cur += c;
    }
    out.push(cur);
    return out;
  }

  async function importCsv(file) {
    const text = await file.text();
    let added = 0;
    for (const raw of text.split(/\r?\n/)) {
      if (!raw.trim()) continue;
      const [name, s, e] = parseCsvLine(raw);
      const start = parseTime(s), end = parseTime(e);
      if (!name || isNaN(start) || isNaN(end)) continue; // skips header / junk rows
      const list = (state.annotations[name.trim()] ||= []);
      if (!list.some((ev) => Math.abs(ev.start - start) < 0.001 && Math.abs(ev.end - end) < 0.001)) {
        list.push({ start: Math.min(start, end), end: Math.max(start, end) });
        added++;
      }
    }
    Object.values(state.annotations).forEach((l) => l.sort((a, b) => a.start - b.start));
    save();
    renderList();
    renderEvents();
    toast(`Imported ${added} event${added === 1 ? '' : 's'}`);
  }

  $('btnOpenFolder').addEventListener('click', openFolder);
  $('btnExport').addEventListener('click', exportCsv);
  $('btnImport').addEventListener('click', () => $('csvInput').click());
  $('csvInput').addEventListener('change', (e) => {
    if (e.target.files[0]) importCsv(e.target.files[0]);
    e.target.value = '';
  });

  // ---------- keyboard shortcuts ----------
  document.addEventListener('keydown', (e) => {
    const tag = e.target.tagName;
    if ((tag === 'INPUT' && e.target.type !== 'checkbox') || tag === 'TEXTAREA') return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key;
    const handled = () => e.preventDefault();
    switch (k) {
      case ' ': togglePlay(); handled(); break;
      case 'ArrowLeft': seek(video.currentTime - (e.shiftKey ? 10 : 1)); handled(); break;
      case 'ArrowRight': seek(video.currentTime + (e.shiftKey ? 10 : 1)); handled(); break;
      case ',': video.pause(); seek(video.currentTime - FRAME); break;
      case '.': video.pause(); seek(video.currentTime + FRAME); break;
      case '[': case 's': case 'S': markStart(); break;
      case ']': case 'e': case 'E': markEnd(); break;
      case 'Escape': cancelPending(); break;
      case '-': stepRate(-1); break;
      case '=': case '+': stepRate(1); break;
      case 'n': case 'N': selectVideo(state.current + 1); break;
      case 'p': case 'P': selectVideo(state.current - 1); break;
      default: return;
    }
    // keep focus off buttons so Space doesn't re-trigger the last clicked button
    if (document.activeElement?.tagName === 'BUTTON') document.activeElement.blur();
  });

  // Prevent buttons from keeping focus after mouse click (Space would click them again)
  document.addEventListener('mouseup', (e) => {
    if (e.target.closest('button')) e.target.closest('button').blur();
  });

  window.addEventListener('beforeunload', save);
  updateTime();
})();
