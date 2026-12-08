/* Video Annotator
 * - Open a folder -> list videos -> pick one -> mark event start/end -> export CSV
 * - CSV line format: {video_name},{start_at},{end_at}   e.g. video.mp4,00:00:10,00:01:00
 * Annotations are auto-saved to localStorage per folder name, so a reload keeps them.
 *
 * Annotate mode (internally "clips"): the folder holds clips already cut around cat activity. Each clip gets
 * { cat: 'yoru'|'asa'|null, pee, poo, notes }; all clips export to one CSV:
 * video_path,cat,pee,poo,notes
 */
(() => {
  'use strict';

  const VIDEO_EXT = /\.(mp4|m4v|webm|mov|ogv|ogg|mkv|avi|mpg|mpeg|3gp)$/i;
  const FRAME = 1 / 30; // frame-step size (seconds); browsers don't expose real fps
  const RATES = [0.25, 0.5, 1, 2, 4, 8, 16];
  const CATS = ['yoru', 'asa'];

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
    mode: 'events',        // 'events' | 'clips'
    clips: {},             // clips mode: { videoName: { cat, pee, poo, notes } }
    tagsOpen: true,        // clips mode: show the tag row under annotated clips in the list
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
    modeSwitch: $('modeSwitch'),
    clipProgress: $('clipProgress'), clipEmpty: $('clipEmpty'), clipForm: $('clipForm'),
    catSeg: $('catSeg'), activity: $('activity'), clipNotes: $('clipNotes'),
    clipStatus: $('clipStatus'), clipReset: $('clipReset'),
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
  const PREF_MODE_KEY = 'video-annotator-pref:mode';
  const CLIP_PREFIX = 'video-annotator-clips:'; // + folder name -> that folder's clip labels
  const storageKey = () => `${STORAGE_PREFIX}${state.folder}`;

  function save() {
    if (!state.folder) return;
    try { localStorage.setItem(storageKey(), JSON.stringify(state.annotations)); } catch { /* ignore */ }
  }

  function load() {
    try { state.annotations = JSON.parse(localStorage.getItem(storageKey())) || {}; }
    catch { state.annotations = {}; }
  }

  function saveClips() {
    if (!state.folder) return;
    try { localStorage.setItem(CLIP_PREFIX + state.folder, JSON.stringify(state.clips)); } catch { /* ignore */ }
  }

  function loadClips() {
    try { state.clips = JSON.parse(localStorage.getItem(CLIP_PREFIX + state.folder)) || {}; }
    catch { state.clips = {}; }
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
    // strip the root folder from the relative path
    const relPath = (f) => (f.webkitRelativePath || f.name).split('/').slice(1).join('/') || f.name;
    const videos = files
      .filter((f) => VIDEO_EXT.test(f.name))
      .map((f) => ({ name: relPath(f), getFile: async () => f }));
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
    loadClips();
    el.folderName.textContent = folderName;
    el.folderName.title = folderName;
    el.videoCount.textContent = `${videos.length} video${videos.length === 1 ? '' : 's'}`;
    unloadVideo();
    renderList();
    renderEvents();
    renderClip();
    if (!videos.length) return toast('No video files found in that folder');
    selectVideo(state.mode === 'clips' ? Math.max(0, nextUnannotated(-1)) : 0);
  }

  // ---------- video list ----------
  /** One line of small tags summarising a clip's annotation, shown under its name in the list. */
  function buildTags(c) {
    const row = document.createElement('div');
    row.className = 'tags';
    const add = (cls, text, title) => {
      const t = document.createElement('span');
      t.className = `tag ${cls}`;
      t.textContent = text;
      if (title) t.title = title;
      row.appendChild(t);
    };
    if (c.cat) add('cat', c.cat);
    else add('no-cat', 'no cat', 'No cat chosen yet');
    if (c.pee) add('pee', 'pee');
    if (c.poo) add('poo', 'poo');
    if (c.notes.trim()) add('notes', 'notes', c.notes);
    return row;
  }

  /** keepScroll: leave the list where it is instead of scrolling the selected video into view. */
  function renderList(keepScroll = false) {
    const q = el.filter.value.trim().toLowerCase();
    const scroll = el.list.scrollTop;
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
      if (state.mode === 'clips') {
        const c = state.clips[v.name];
        if (c && state.tagsOpen) li.appendChild(buildTags({ ...EMPTY_CLIP, ...c }));
      } else if (n) {
        const b = document.createElement('span');
        b.className = 'badge';
        b.textContent = n;
        li.appendChild(b);
      }
      li.addEventListener('click', () => selectVideo(i));
      el.list.appendChild(li);
    });
    el.list.scrollTop = scroll;
    if (!keepScroll) el.list.querySelector('.selected')?.scrollIntoView({ block: 'nearest' });
  }
  el.filter.addEventListener('input', () => renderList());
  $('tagActions').querySelectorAll('button').forEach((b) =>
    b.addEventListener('click', () => {
      state.tagsOpen = b.dataset.tags === 'open';
      renderList(true);
    }));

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
    renderClip();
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
    if (!name || state.mode === 'clips') return [];
    return (state.annotations[name] ||= []);
  };

  function markStart() {
    if (state.mode === 'clips') return;
    if (!video.src) return toast('Load a video first');
    state.pendingStart = video.currentTime;
    renderPending();
    toast(`Start @ ${fmt(state.pendingStart)}`);
  }

  function markEnd() {
    if (state.mode === 'clips') return;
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
    const clips = state.mode === 'clips';
    // Annotate mode keeps the marking row on screen (same layout as Events mode) but disabled for now
    ['btnStart', 'btnEnd', 'btnCancel'].forEach((id) => {
      const b = $(id);
      b.dataset.title ??= b.title; // remember the Events-mode tooltip
      b.disabled = clips;
      b.title = clips ? 'Not used in Annotate mode yet' : b.dataset.title;
    });
    el.pendingInfo.textContent = clips ? 'Event marking off in Annotate mode'
      : p === null ? 'No open event' : `Open: ${fmt(p)} → …`;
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

  // ---------- clips mode ----------
  const EMPTY_CLIP = { cat: null, pee: false, poo: false, notes: '' };

  function nextUnannotated(from) {
    const len = state.videos.length;
    for (let k = 1; k <= len; k++) {
      const i = (from + k + len) % len;
      if (!state.clips[state.videos[i].name]) return i;
    }
    return -1;
  }

  function renderClip() {
    const name = currentName();
    const total = state.videos.length;
    const done = state.videos.filter((v) => state.clips[v.name]).length;
    el.clipProgress.textContent = total ? `${done} / ${total} done` : '';
    el.clipForm.hidden = !name;
    el.clipEmpty.hidden = !!name;
    if (!name) return;
    const saved = state.clips[name];
    const c = saved || EMPTY_CLIP;
    el.catSeg.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.cat === c.cat));
    el.activity.querySelectorAll('button').forEach((b) => {
      const on = !!c[b.dataset.flag];
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on);
    });
    if (el.clipNotes.value !== c.notes) el.clipNotes.value = c.notes;
    el.clipStatus.textContent = !saved ? 'Not annotated yet' : c.cat ? 'Annotated' : 'Annotated, but no cat chosen';
    el.clipStatus.classList.toggle('warn', !!saved && !c.cat);
    el.clipReset.disabled = !saved;
  }

  function updateClip(patch) {
    const name = currentName();
    if (!name) return toast('Pick a clip first');
    const prev = state.clips[name];
    state.clips[name] = { ...EMPTY_CLIP, ...prev, ...patch };
    saveClips();
    renderClip();
    // typing notes only changes the list when the "notes" tag appears or disappears
    const notesTagChanged = !!(prev?.notes || '').trim() !== !!state.clips[name].notes.trim();
    if (!prev || !('notes' in patch) || notesTagChanged) renderList(true);
  }

  const toggleCat = (cat) => updateClip({ cat: state.clips[currentName()]?.cat === cat ? null : cat });
  const toggleFlag = (k) => updateClip({ [k]: !state.clips[currentName()]?.[k] });

  el.catSeg.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => toggleCat(b.dataset.cat)));
  el.activity.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => toggleFlag(b.dataset.flag)));
  el.clipNotes.addEventListener('input', () => updateClip({ notes: el.clipNotes.value }));
  el.clipReset.addEventListener('click', () => {
    const name = currentName();
    if (!name || !state.clips[name]) return;
    if (state.clips[name].notes && !confirm('Remove this clip\'s annotation, including its notes?')) return;
    delete state.clips[name];
    saveClips();
    renderClip();
    renderList();
  });
  const gotoNextTodo = () => {
    const i = nextUnannotated(state.current);
    if (i < 0) return toast('Every clip is annotated');
    selectVideo(i);
  };

  function download(filename, text, type) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type }));
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  const CLIP_HEADER = ['video_path', 'cat', 'pee', 'poo', 'notes'];

  /** All annotated clips as one CSV: video_path,cat,pee,poo,notes. Unannotated clips are left out. */
  function exportClipsCsv() {
    const names = Object.keys(state.clips).sort(byName);
    if (!names.length) return toast('No annotated clips to export');
    const lines = names.map((name) => {
      const c = { ...EMPTY_CLIP, ...state.clips[name] };
      return [csvField(name), csvField(c.cat || ''), c.pee, c.poo, csvField(c.notes)].join(',');
    });
    const header = CLIP_HEADER.map(csvField).join(',');
    download(`${state.folder || 'clips'}_clips.csv`, [header, ...lines].join('\n') + '\n', 'text/csv');
    const noCat = names.filter((n) => !state.clips[n].cat).length;
    toast(`Exported ${names.length} clip${names.length === 1 ? '' : 's'}` + (noCat ? ` (${noCat} without a cat)` : ''));
  }

  /** Full CSV parser: quoted fields may hold commas, "" and line breaks (notes can be multi-line). */
  function parseCsv(text) {
    const rows = [];
    let row = [], cur = '', q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) {
        if (c === '"' && text[i + 1] === '"') { cur += '"'; i++; }
        else if (c === '"') q = false;
        else cur += c;
      } else if (c === '"') q = true;
      else if (c === ',') { row.push(cur); cur = ''; }
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        row.push(cur); rows.push(row); row = []; cur = '';
      } else cur += c;
    }
    if (cur || row.length) { row.push(cur); rows.push(row); }
    return rows;
  }

  /** Load a clips CSV. Clips already annotated in this browser are kept as they are. */
  async function importClipsCsv(file) {
    const rows = parseCsv((await file.text()).replace(/^\uFEFF/, ''));
    if (rows.length && rows[0][0].trim() === 'video_path') rows.shift();
    const bool = (s) => /^(true|1|yes)$/i.test(String(s).trim());
    let added = 0, kept = 0;
    for (const [name, cat, pee, poo, notes] of rows) {
      const path = (name || '').trim();
      if (!path) continue;
      if (state.clips[path]) { kept++; continue; }
      const k = (cat || '').trim().toLowerCase();
      state.clips[path] = { cat: CATS.includes(k) ? k : null, pee: bool(pee), poo: bool(poo), notes: notes || '' };
      added++;
    }
    saveClips();
    renderClip();
    toast(`Imported ${added} clip${added === 1 ? '' : 's'}` + (kept ? `, kept ${kept} already annotated here` : ''));
  }

  function setMode(mode) {
    state.mode = mode;
    document.body.classList.toggle('clips-mode', mode === 'clips');
    el.modeSwitch.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
    try { localStorage.setItem(PREF_MODE_KEY, mode); } catch { /* ignore */ }
    if (mode === 'clips') state.pendingStart = null;
    renderList();
    renderEvents();
    renderClip();
    updateTime();
  }
  el.modeSwitch.querySelectorAll('button').forEach((b) =>
    b.addEventListener('click', () => setMode(b.dataset.mode)));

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
    download(`${state.folder || 'annotations'}_events.csv`, [header, ...lines].join('\n') + '\n', 'text/csv');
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
  /** Delete every folder's saved annotations of the current mode from localStorage (after confirmation). */
  function clearAll() {
    const clips = state.mode === 'clips';
    const prefix = clips ? CLIP_PREFIX : STORAGE_PREFIX;
    const what = clips ? 'clip annotation' : 'event';
    const keys = [];
    let count = 0;
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k.startsWith(prefix)) continue;
      keys.push(k);
      try {
        const data = JSON.parse(localStorage.getItem(k)) || {};
        count += clips ? Object.keys(data).length : Object.values(data).reduce((n, l) => n + l.length, 0);
      } catch { /* corrupt entry: still remove it */ }
    }
    if (!count) {
      keys.forEach((k) => localStorage.removeItem(k));
      return toast(`No saved ${what}s to clear`);
    }
    const folders = keys.length;
    if (!confirm(`Delete all ${count} saved ${what}${count === 1 ? '' : 's'} ` +
      `(${folders} folder${folders === 1 ? '' : 's'}) from this browser?\n\n` +
      'This cannot be undone. Export a CSV first if you need them.')) return;
    keys.forEach((k) => localStorage.removeItem(k));
    if (clips) state.clips = {};
    else { state.annotations = {}; state.pendingStart = null; }
    renderList();
    renderEvents();
    renderClip();
    updateTime();
    toast(`All saved ${what}s cleared`);
  }

  $('btnExport').addEventListener('click', () => (state.mode === 'clips' ? exportClipsCsv() : exportCsv()));
  $('btnClear').addEventListener('click', clearAll);
  $('btnImport').addEventListener('click', () => $('csvInput').click());
  $('csvInput').addEventListener('change', (e) => {
    const f = e.target.files[0];
    if (f) (state.mode === 'clips' ? importClipsCsv(f) : importCsv(f));
    e.target.value = '';
  });

  // ---------- keyboard shortcuts ----------
  document.addEventListener('keydown', (e) => {
    const tag = e.target.tagName;
    if ((tag === 'INPUT' && e.target.type !== 'checkbox') || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key;
    const handled = () => e.preventDefault();
    if (state.mode === 'clips') {
      switch (k) {
        case '1': toggleCat('yoru'); break;
        case '2': toggleCat('asa'); break;
        case '3': toggleFlag('pee'); break;
        case '4': toggleFlag('poo'); break;
        case 'u': case 'U': gotoNextTodo(); break;
        case '[': case ']': case 's': case 'S': case 'e': case 'E': case 'Escape': return; // event marking is off
        default: break;
      }
    }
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
      case '1': case '2': case '3': case '4': case 'u': case 'U': if (state.mode === 'clips') break; return;
      default: return;
    }
    // keep focus off buttons so Space doesn't re-trigger the last clicked button
    if (document.activeElement?.tagName === 'BUTTON') document.activeElement.blur();
  });

  // Prevent buttons from keeping focus after mouse click (Space would click them again)
  document.addEventListener('mouseup', (e) => {
    if (e.target.closest('button')) e.target.closest('button').blur();
  });

  // ---------- resizable panels ----------
  // Dragging a bar sets the width of the side panel next to it; widths are remembered.
  const PREF_PANELS_KEY = 'video-annotator-pref:panels';
  const layoutEl = document.querySelector('.layout');
  const PANEL_MIN = 180, CENTER_MIN = 320;
  const panelWidths = {};
  function setPanelWidth(side, px) {
    if (px == null) { delete panelWidths[side]; layoutEl.style.removeProperty(`--${side}-w`); }
    else { panelWidths[side] = Math.round(px); layoutEl.style.setProperty(`--${side}-w`, `${panelWidths[side]}px`); }
  }
  try {
    const saved = JSON.parse(localStorage.getItem(PREF_PANELS_KEY)) || {};
    ['left', 'right'].forEach((side) => { if (saved[side] > 0) setPanelWidth(side, saved[side]); });
  } catch { /* ignore */ }
  const savePanels = () => { try { localStorage.setItem(PREF_PANELS_KEY, JSON.stringify(panelWidths)); } catch { /* ignore */ } };

  document.querySelectorAll('.gutter').forEach((g) => {
    const side = g.dataset.side;
    let drag = null;
    g.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      const otherEl = side === 'left'
        ? g.nextElementSibling.nextElementSibling // right gutter
        : layoutEl.querySelector('.gutter[data-side=left]');
      const box = layoutEl.getBoundingClientRect();
      const pad = parseFloat(getComputedStyle(layoutEl).paddingLeft) || 0;
      // width the other side panel currently takes, so the player never gets squeezed below its minimum
      const otherW = side === 'left'
        ? box.right - pad - otherEl.getBoundingClientRect().right
        : otherEl.getBoundingClientRect().left - box.left - pad;
      drag = { box, pad, max: box.width - 2 * pad - otherW - CENTER_MIN - 2 * (8 + 4) };
      g.setPointerCapture(e.pointerId);
      g.classList.add('dragging');
      document.body.classList.add('resizing');
    });
    g.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const { box, pad, max } = drag;
      const raw = side === 'left' ? e.clientX - box.left - pad - 5 : box.right - pad - e.clientX - 5;
      setPanelWidth(side, Math.max(PANEL_MIN, Math.min(max, raw)));
      updateTime(); // timebars re-measure their width (tick labels)
    });
    const end = () => {
      if (!drag) return;
      drag = null;
      g.classList.remove('dragging');
      document.body.classList.remove('resizing');
      savePanels();
      updateTime();
    };
    g.addEventListener('pointerup', end);
    g.addEventListener('pointercancel', end);
    g.addEventListener('dblclick', () => { setPanelWidth(side, null); savePanels(); updateTime(); });
  });

  window.addEventListener('beforeunload', () => { save(); saveClips(); });
  try { if (localStorage.getItem(PREF_MODE_KEY) === 'clips') setMode('clips'); } catch { /* ignore */ }
  renderClip();
  updateTime();
})();
