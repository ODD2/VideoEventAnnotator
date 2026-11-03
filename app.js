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
    eventsView: 'current', // 'current' | 'all'
    openGroups: new Set(), // video names whose group is expanded in 'all' view
  };

  // ---------- DOM ----------
  const $ = (id) => document.getElementById(id);
  const video = $('video');
  const el = {
    list: $('videoList'), filter: $('filter'), folderName: $('folderName'), videoCount: $('videoCount'),
    title: $('videoTitle'), placeholder: $('placeholder'),
    cur: $('curTime'), dur: $('durTime'),
    zoomWidth: $('zoomWidth'), zoomRange: $('zoomRange'),
    play: $('btnPlay'), speeds: $('speeds'),
    pendingInfo: $('pendingInfo'), eventsWrap: $('eventsWrap'), eventCount: $('eventCount'),
    eventsView: $('eventsView'), foldActions: $('foldActions'),
    toast: $('toast'),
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
  const STORAGE_PREFIX = 'video-annotator:';    // + folder name -> that folder's events
  const PREF_ZOOM_KEY = 'video-annotator-pref:zoom';
  const PREF_VIEW_KEY = 'video-annotator-pref:eventsView';
  const storageKey = () => `${STORAGE_PREFIX}${state.folder}`;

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
    syncPlayButton(); // load() can drop the queued 'pause' event, so sync explicitly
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
    state.openGroups.add(state.videos[i].name); // expand the current video's group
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
  function syncPlayButton() {
    el.play.textContent = video.paused ? '▶' : '❚❚';
  }
  ['play', 'pause', 'emptied', 'loadstart', 'ended'].forEach((ev) => video.addEventListener(ev, syncPlayButton));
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

  // ---------- timebars: full-length overview + zoomed window ----------
  const TICK_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200];
  let zoomWidth = parseFloat(el.zoomWidth.value); // seconds shown by the zoom bar
  let dragging = false;
  let wasPlaying = false;

  const duration = () => (isFinite(video.duration) ? video.duration : 0);

  function fmtTick(sec) {
    const s = Math.round(sec);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
    return h ? `${h}:${pad(m)}:${pad(ss)}` : `${m}:${pad(ss)}`;
  }

  /**
   * A draggable time bar showing the range returned by getRange() -> [from, to] seconds.
   * While dragging, the range is frozen so the bar doesn't scroll under the pointer.
   */
  function createTimebar(root, getRange, { ticks = false } = {}) {
    const mk = (cls, parent = root) => {
      const d = document.createElement('div');
      d.className = cls;
      parent.appendChild(d);
      return d;
    };
    const tickLayer = ticks ? mk('tl-ticks') : null;
    const windowEl = mk('tl-window');
    const evLayer = mk('tl-events');
    const pending = mk('tl-pending');
    const progress = mk('tl-progress');
    const handle = mk('tl-handle');
    const hover = mk('tl-hover');
    windowEl.hidden = pending.hidden = hover.hidden = true;
    let evEls = [];
    let frozen = null;
    let tickKey = '';

    const range = () => frozen || getRange();
    const clamp = (p) => Math.max(0, Math.min(100, p));
    const pos = (t, [a, b]) => (b > a ? ((t - a) / (b - a)) * 100 : 0);
    const place = (node, s, e, rg) => {
      const l = clamp(pos(s, rg)), r = clamp(pos(e, rg));
      node.style.left = `${l}%`;
      node.style.width = `${r - l}%`;
    };
    const timeAtX = (x) => {
      const r = root.getBoundingClientRect();
      const [a, b] = range();
      return a + Math.max(0, Math.min(1, (x - r.left) / r.width)) * (b - a);
    };

    root.addEventListener('pointerdown', (e) => {
      if (!video.src || !duration()) return;
      frozen = getRange();
      dragging = true;
      wasPlaying = !video.paused;
      video.pause();
      root.setPointerCapture(e.pointerId);
      seek(timeAtX(e.clientX));
    });
    root.addEventListener('pointermove', (e) => {
      if (!duration()) return;
      const t = timeAtX(e.clientX);
      hover.hidden = false;
      hover.style.left = `${pos(t, range())}%`;
      hover.textContent = fmt(t);
      if (frozen) seek(t);
    });
    const endDrag = () => {
      if (!frozen) return;
      frozen = null;
      dragging = false;
      if (wasPlaying) video.play();
      updateTime();
    };
    root.addEventListener('pointerup', endDrag);
    root.addEventListener('pointercancel', endDrag);
    root.addEventListener('pointerleave', () => { if (!frozen) hover.hidden = true; });

    function setEvents(evs) {
      evLayer.innerHTML = '';
      evEls = evs.map((ev, i) => {
        const d = mk('tl-ev', evLayer);
        d.title = `#${i + 1}  ${fmt(ev.start)} → ${fmt(ev.end)}`;
        return d;
      });
      layout();
    }

    function renderTicks([a, b]) {
      const key = `${a.toFixed(2)}|${b.toFixed(2)}|${root.clientWidth}`;
      if (key === tickKey) return;
      tickKey = key;
      tickLayer.innerHTML = '';
      if (b <= a) return;
      const maxTicks = Math.max(2, Math.floor(root.clientWidth / 70));
      const step = TICK_STEPS.find((s) => (b - a) / s <= maxTicks) || TICK_STEPS[TICK_STEPS.length - 1];
      const minor = step / (step % 5 === 0 ? 5 : 2);
      for (let t = Math.ceil(a / minor) * minor; t <= b + 1e-6; t += minor) {
        const major = Math.abs(t / step - Math.round(t / step)) < 1e-6;
        const tk = mk(major ? 'tick major' : 'tick', tickLayer);
        tk.style.left = `${pos(t, [a, b])}%`;
        if (major) tk.dataset.label = fmtTick(t);
      }
    }

    function layout() {
      const rg = range();
      const t = video.currentTime || 0;
      const p = clamp(pos(t, rg));
      handle.style.left = `${p}%`;
      progress.style.width = `${p}%`;
      const evs = currentEvents();
      evEls.forEach((d, i) => {
        const ev = evs[i];
        if (!ev) return;
        d.hidden = ev.end < rg[0] || ev.start > rg[1];
        place(d, ev.start, ev.end, rg);
        d.classList.toggle('active', t >= ev.start && t <= ev.end);
      });
      const ps = state.pendingStart;
      pending.hidden = ps === null;
      if (ps !== null) place(pending, Math.min(ps, t), Math.max(ps, t), rg);
      if (tickLayer) renderTicks(rg);
    }

    return { setEvents, layout, range, windowEl, place };
  }

  // Zoom window: centred on the playhead, clamped to the video bounds.
  function zoomRangeNow() {
    const d = duration();
    const w = Math.min(zoomWidth, d);
    const a = Math.max(0, Math.min(d - w, (video.currentTime || 0) - w / 2));
    return [a, a + w];
  }

  const overview = createTimebar($('timeline'), () => [0, duration()]);
  const zoomBar = createTimebar($('zoomline'), zoomRangeNow, { ticks: true });

  el.zoomWidth.addEventListener('change', () => {
    zoomWidth = parseFloat(el.zoomWidth.value);
    el.zoomWidth.blur(); // give keyboard shortcuts back
    try { localStorage.setItem(PREF_ZOOM_KEY, el.zoomWidth.value); } catch { /* ignore */ }
    updateTime();
  });
  try {
    const z = localStorage.getItem(PREF_ZOOM_KEY);
    if (z && [...el.zoomWidth.options].some((o) => o.value === z)) {
      el.zoomWidth.value = z;
      zoomWidth = parseFloat(z);
    }
  } catch { /* ignore */ }

  function updateTime() {
    const t = video.currentTime || 0;
    const d = duration();
    el.cur.textContent = fmt(t);
    el.dur.textContent = fmt(d);
    overview.layout();
    zoomBar.layout();
    // outline the zoomed window on the overview bar
    const [a, b] = zoomBar.range();
    overview.windowEl.hidden = !(d > 0 && b - a < d);
    if (!overview.windowEl.hidden) overview.place(overview.windowEl, a, b, [0, d]);
    el.zoomRange.textContent = d ? `${fmt(a, false)}\n${fmt(b, false)}` : '';
    renderPending();
    highlightActive(t);
  }
  video.addEventListener('timeupdate', updateTime);
  video.addEventListener('seeked', updateTime);
  video.addEventListener('loadedmetadata', () => { updateTime(); renderTimelineEvents(); });
  window.addEventListener('resize', updateTime);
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
    el.pendingInfo.textContent = p === null ? 'No open event' : `Open: ${fmt(p)} → …`;
    el.pendingInfo.classList.toggle('open', p !== null);
    overview.layout();
    zoomBar.layout();
  }

  function renderTimelineEvents() {
    const evs = currentEvents();
    overview.setEvents(evs);
    zoomBar.setEvents(evs);
    highlightActive(video.currentTime);
  }

  function highlightActive(t) {
    const cur = currentName();
    el.eventsWrap.querySelectorAll('tr[data-video]').forEach((tr) => {
      const ev = tr._ev;
      tr.classList.toggle('active', tr.dataset.video === cur && t >= ev.start && t <= ev.end);
    });
  }

  const byName = (a, b) => a.localeCompare(b, undefined, { numeric: true });

  /** Play an event, loading its video first if it isn't the current one. */
  async function playAt(name, t) {
    const idx = state.videos.findIndex((v) => v.name === name);
    if (idx < 0) return toast(`${name} is not in the open folder`);
    if (idx !== state.current) {
      await selectVideo(idx);
      if (state.current !== idx || !video.src) return;
      if (video.readyState < 1) {
        await new Promise((r) => video.addEventListener('loadedmetadata', r, { once: true }));
      }
    }
    seek(t);
    video.play();
  }

  function buildRow(name, ev, i) {
    const isCur = name === currentName();
    const tr = document.createElement('tr');
    tr.dataset.video = name;
    tr._ev = ev;
    const dis = isCur ? '' : 'disabled title="Only for the current video"';
    tr.innerHTML = `
      <td>${i + 1}</td>
      <td><input class="t" data-k="start" value="${fmt(ev.start)}" /></td>
      <td><input class="t" data-k="end" value="${fmt(ev.end)}" /></td>
      <td class="row-btns">
        <button data-a="go" title="Play from start">▶</button>
        <button data-a="setStart" ${dis || 'title="Set start to current time"'}>⇤</button>
        <button data-a="setEnd" ${dis || 'title="Set end to current time"'}>⇥</button>
        <button data-a="del" title="Delete">✕</button>
      </td>`;
    tr.querySelectorAll('input.t').forEach((inp) => {
      inp.addEventListener('change', () => {
        const v = parseTime(inp.value);
        if (isNaN(v)) { inp.classList.add('bad'); return toast('Invalid time'); }
        updateEvent(name, ev, inp.dataset.k, v);
      });
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') inp.blur(); });
    });
    tr.querySelector('[data-a=go]').addEventListener('click', () => playAt(name, ev.start));
    tr.querySelector('[data-a=setStart]').addEventListener('click', () => updateEvent(name, ev, 'start', video.currentTime));
    tr.querySelector('[data-a=setEnd]').addEventListener('click', () => updateEvent(name, ev, 'end', video.currentTime));
    tr.querySelector('[data-a=del]').addEventListener('click', () => {
      const list = state.annotations[name] || [];
      list.splice(list.indexOf(ev), 1);
      save(); renderEvents(); renderList();
    });
    return tr;
  }

  function buildTable(name, evs) {
    const table = document.createElement('table');
    table.className = 'event-table';
    table.innerHTML = '<thead><tr><th>#</th><th>Start</th><th>End</th><th></th></tr></thead>';
    const body = document.createElement('tbody');
    evs.forEach((ev, i) => body.appendChild(buildRow(name, ev, i)));
    table.appendChild(body);
    return table;
  }

  function emptyNote(text) {
    const p = document.createElement('p');
    p.className = 'empty muted';
    p.textContent = text;
    return p;
  }

  function renderEvents() {
    const wrap = el.eventsWrap;
    const scroll = wrap.scrollTop;
    wrap.innerHTML = '';
    const all = state.eventsView === 'all';
    el.foldActions.hidden = !all;

    if (!all) {
      const name = currentName();
      const evs = currentEvents();
      el.eventCount.textContent = name ? `(${evs.length})` : '';
      if (name && evs.length) wrap.appendChild(buildTable(name, evs));
      else if (name) wrap.appendChild(emptyNote('No events for this video yet.'));
    } else {
      const names = Object.keys(state.annotations).filter((n) => state.annotations[n].length).sort(byName);
      const total = names.reduce((n, k) => n + state.annotations[k].length, 0);
      el.eventCount.textContent = `(${total} in ${names.length} video${names.length === 1 ? '' : 's'})`;
      if (!names.length) wrap.appendChild(emptyNote('No events in this folder yet.'));
      names.forEach((name) => {
        const evs = state.annotations[name];
        const det = document.createElement('details');
        det.className = 'ev-group' + (name === currentName() ? ' current' : '');
        det.open = state.openGroups.has(name);
        const sum = document.createElement('summary');
        const label = document.createElement('span');
        label.className = 'g-name';
        label.textContent = name;
        label.title = name;
        const badge = document.createElement('span');
        badge.className = 'badge';
        badge.textContent = evs.length;
        sum.append(label, badge);
        const idx = state.videos.findIndex((v) => v.name === name);
        if (idx >= 0 && name !== currentName()) {
          const open = document.createElement('button');
          open.className = 'g-open';
          open.textContent = 'Open';
          open.title = 'Load this video';
          open.addEventListener('click', (e) => { e.preventDefault(); selectVideo(idx); });
          sum.appendChild(open);
        }
        det.appendChild(sum);
        det.appendChild(buildTable(name, evs));
        det.addEventListener('toggle', () => {
          if (det.open) state.openGroups.add(name); else state.openGroups.delete(name);
        });
        wrap.appendChild(det);
      });
    }
    wrap.scrollTop = scroll;
    renderTimelineEvents();
  }

  function updateEvent(name, ev, key, value) {
    if (name === currentName() && isFinite(video.duration)) value = Math.min(value, video.duration);
    ev[key] = Math.max(0, value);
    if (ev.end < ev.start) [ev.start, ev.end] = [ev.end, ev.start];
    (state.annotations[name] || []).sort((a, b) => a.start - b.start || a.end - b.end);
    save();
    renderEvents();
  }

  function setEventsView(view) {
    state.eventsView = view;
    el.eventsView.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
    try { localStorage.setItem(PREF_VIEW_KEY, view); } catch { /* ignore */ }
    renderEvents();
  }
  el.eventsView.querySelectorAll('button').forEach((b) =>
    b.addEventListener('click', () => setEventsView(b.dataset.view)));
  el.foldActions.querySelectorAll('button').forEach((b) =>
    b.addEventListener('click', () => {
      const open = b.dataset.fold === 'open';
      el.eventsWrap.querySelectorAll('details.ev-group').forEach((d) => (d.open = open));
    }));
  try {
    const v = localStorage.getItem(PREF_VIEW_KEY);
    if (v === 'all' || v === 'current') setEventsView(v);
  } catch { /* ignore */ }

  // ---------- CSV export / import ----------
  // Video names are always double-quoted; embedded quotes are escaped as "".
  const csvField = (s) => `"${s.replace(/"/g, '""')}"`;

  function exportCsv() {
    const lines = [];
    const names = Object.keys(state.annotations).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    for (const name of names) {
      const evs = [...state.annotations[name]].sort((a, b) => a.start - b.start);
      for (const ev of evs) lines.push(`${csvField(name)},${fmt(ev.start, false)},${fmt(ev.end, false)}`);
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
  /** Delete every folder's saved events from localStorage (after confirmation). */
  function clearAllEvents() {
    const keys = [];
    let count = 0;
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k.startsWith(STORAGE_PREFIX)) continue;
      keys.push(k);
      try { Object.values(JSON.parse(localStorage.getItem(k)) || {}).forEach((l) => (count += l.length)); }
      catch { /* corrupt entry: still remove it */ }
    }
    if (!count) {
      keys.forEach((k) => localStorage.removeItem(k));
      return toast('No saved events to clear');
    }
    const folders = keys.length;
    if (!confirm(`Delete all ${count} saved event${count === 1 ? '' : 's'} ` +
      `(${folders} folder${folders === 1 ? '' : 's'}) from this browser?\n\n` +
      'This cannot be undone. Export a CSV first if you need them.')) return;
    keys.forEach((k) => localStorage.removeItem(k));
    state.annotations = {};
    state.pendingStart = null;
    renderList();
    renderEvents();
    updateTime();
    toast('All saved events cleared');
  }

  $('btnExport').addEventListener('click', exportCsv);
  $('btnClear').addEventListener('click', clearAllEvents);
  $('btnImport').addEventListener('click', () => $('csvInput').click());
  $('csvInput').addEventListener('change', (e) => {
    if (e.target.files[0]) importCsv(e.target.files[0]);
    e.target.value = '';
  });

  // ---------- keyboard shortcuts ----------
  document.addEventListener('keydown', (e) => {
    const tag = e.target.tagName;
    if ((tag === 'INPUT' && e.target.type !== 'checkbox') || tag === 'TEXTAREA' || tag === 'SELECT') return;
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
