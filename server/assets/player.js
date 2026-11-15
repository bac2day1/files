(function () {
  var video = document.getElementById('v');
  var root = document.getElementById('player');
  if (!video || !root) return;
  video.removeAttribute('controls');

  var ICON = {
    play: '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>',
    pause: '<svg viewBox="0 0 24 24"><path d="M6 5h4v14H6zM14 5h4v14h-4z"/></svg>',
    vol: '<svg viewBox="0 0 24 24"><path d="M3 9v6h4l5 5V4L7 9zm13.5 3a4.5 4.5 0 0 0-2.5-4v8a4.5 4.5 0 0 0 2.5-4z"/></svg>',
    mute: '<svg viewBox="0 0 24 24"><path d="M16.5 12a4.5 4.5 0 0 0-2.5-4v2.2l2.5 2.5zM19 12a7 7 0 0 1-.9 3.4l1.5 1.5A9 9 0 0 0 21 12a9 9 0 0 0-6.5-8.6v2.1A7 7 0 0 1 19 12zM4.3 3 3 4.3 7.7 9H3v6h4l5 5v-6.7l4.3 4.3a8 8 0 0 1-2.3 1.2v2.1a10 10 0 0 0 3.6-1.9l2.1 2.1 1.3-1.3L4.3 3zM12 4 9.9 6.1 12 8.2z"/></svg>',
    full: '<svg viewBox="0 0 24 24"><path d="M5 5h5v2H7v3H5zm9 0h5v5h-2V7h-3zM5 14h2v3h3v2H5zm12 0h2v5h-5v-2h3z"/></svg>',
    exit: '<svg viewBox="0 0 24 24"><path d="M8 5h2v5H5V8h3zm6 0h2v3h3v2h-5zM5 14h5v5H8v-3H5zm9 0h5v2h-3v3h-2z"/></svg>',
    pip: '<svg viewBox="0 0 24 24"><path d="M19 7h-8v6h8V7zm2-4H3a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h18a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2zm0 16H3V5h18v14z"/></svg>',
    dl: '<svg viewBox="0 0 24 24"><path d="M5 20h14v-2H5v2zM19 9h-4V3H9v6H5l7 7 7-7z"/></svg>'
  };

  function el(tag, cls, html) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (html) e.innerHTML = html;
    return e;
  }

  var title = el('div', 'p-title');
  title.textContent = root.getAttribute('data-title') || '';
  var big = el('button', 'p-big', ICON.play);
  big.setAttribute('aria-label', 'Play');
  var spin = el('div', 'p-spin');
  var err = el('div', 'p-err');
  err.textContent = 'This video could not be played in your browser.';

  var bar = el('div', 'p-bar');
  var seek = el('div', 'p-seek');
  var track = el('div', 'track');
  var buf = el('div', 'buf');
  var fill = el('div', 'fill');
  var knob = el('div', 'knob');
  track.append(buf, fill, knob);
  seek.appendChild(track);

  var row = el('div', 'p-row');
  var playBtn = el('button', 'p-btn', ICON.play);
  playBtn.setAttribute('aria-label', 'Play');
  var volWrap = el('div', 'p-volwrap');
  var muteBtn = el('button', 'p-btn', ICON.vol);
  muteBtn.setAttribute('aria-label', 'Mute');
  var vol = el('input', 'p-vol');
  vol.type = 'range'; vol.min = '0'; vol.max = '1'; vol.step = '0.02'; vol.value = '1';
  vol.setAttribute('aria-label', 'Volume');
  volWrap.append(muteBtn, vol);
  var time = el('span', 'p-time', '0:00 / 0:00');
  var sp = el('div', 'sp');
  var SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
  var CHIPS = [0.5, 1, 1.25, 1.5, 2];
  var chipEls = {};
  CHIPS.forEach(function (s) {
    var c = el('button', 'p-chip');
    c.textContent = s + '\u00d7';
    c.setAttribute('aria-label', s + ' times speed');
    c.addEventListener('click', function () { setSpeed(s); });
    chipEls[s] = c;
    sp.appendChild(c);
  });
  var pipBtn = el('button', 'p-btn', ICON.pip);
  pipBtn.setAttribute('aria-label', 'Picture in picture');
  pipBtn.title = 'Picture in picture (P)';
  pipBtn.hidden = !document.pictureInPictureEnabled;
  var dlBtn = el('a', 'p-btn', ICON.dl);
  dlBtn.setAttribute('aria-label', 'Download');
  dlBtn.title = 'Download';
  dlBtn.href = root.getAttribute('data-download') || '#';
  dlBtn.setAttribute('download', '');
  var fullBtn = el('button', 'p-btn', ICON.full);
  fullBtn.setAttribute('aria-label', 'Fullscreen');
  var flash = el('div', 'p-flash');
  var right = el('div', 'p-right');
  right.append(sp, dlBtn, pipBtn, fullBtn);
  row.append(playBtn, volWrap, time, right);
  bar.append(seek, row);
  root.append(title, big, spin, err, flash, bar);

  // Arrow-key skips show a sweep on the side that was skipped; repeated skips the same way add up.
  var skipTotal = 0, skipSide = '', skipEl = null, skipTimer;
  function skipMark(by) {
    var side = by > 0 ? 'right' : 'left';
    skipTotal = (side === skipSide ? skipTotal : 0) + Math.abs(by);
    skipSide = side;
    if (skipEl) skipEl.remove();
    skipEl = el('div', 'p-skip ' + side, '<span class="p-skip-arrows"><i></i><i></i><i></i></span><b>' + skipTotal + ' seconds</b>');
    skipEl.setAttribute('aria-hidden', 'true');
    root.appendChild(skipEl);
    clearTimeout(skipTimer);
    skipTimer = setTimeout(function () { if (skipEl) skipEl.remove(); skipEl = null; skipSide = ''; skipTotal = 0; }, 800);
  }
  function skipBy(by) {
    video.currentTime = Math.min(video.duration || Infinity, Math.max(0, video.currentTime + by));
    skipMark(by);
  }

  function store(key, val) { try { localStorage.setItem(key, String(val)); } catch (e) {} }
  function stored(key, fallback, min, max) {
    try {
      var raw = localStorage.getItem(key);
      var n = Number(raw);
      if (raw !== null && isFinite(n) && n >= min && n <= max) return n;
    } catch (e) {}
    return fallback;
  }
  var flashTimer;
  function say(text) {
    flash.textContent = text;
    flash.classList.add('on');
    clearTimeout(flashTimer);
    flashTimer = setTimeout(function () { flash.classList.remove('on'); }, 900);
  }
  var speed = stored('files-video-speed', 1, 0.25, 4);
  function paintSpeed() {
    Object.keys(chipEls).forEach(function (k) { chipEls[k].classList.toggle('on', Number(k) === speed); });
  }
  function setSpeed(s, quiet) {
    speed = s;
    video.playbackRate = s;
    store('files-video-speed', s);
    paintSpeed();
    if (!quiet) say(s + '\u00d7');
  }
  function stepSpeed(dir) {
    var best = 0;
    SPEEDS.forEach(function (s, i) { if (Math.abs(s - speed) < Math.abs(SPEEDS[best] - speed)) best = i; });
    setSpeed(SPEEDS[Math.min(SPEEDS.length - 1, Math.max(0, best + dir))]);
  }
  video.volume = stored('files-video-volume', 1, 0, 1);
  setSpeed(speed, true);
  video.addEventListener('loadedmetadata', function () { video.playbackRate = speed; });
  function pip() {
    var go = document.pictureInPictureElement ? document.exitPictureInPicture() : video.requestPictureInPicture();
    if (go && go.catch) go.catch(function () { say('Picture-in-picture is not available'); });
  }
  pipBtn.addEventListener('click', pip);

  function fmt(s) {
    if (!isFinite(s)) return '0:00';
    s = Math.floor(s);
    var h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
    var ss = (x < 10 ? '0' : '') + x;
    return h ? h + ':' + (m < 10 ? '0' : '') + m + ':' + ss : m + ':' + ss;
  }

  function toggle() { if (video.paused) video.play().catch(function () {}); else video.pause(); }
  function setPlayIcons() {
    var p = video.paused;
    playBtn.innerHTML = p ? ICON.play : ICON.pause;
    playBtn.setAttribute('aria-label', p ? 'Play' : 'Pause');
    big.innerHTML = p ? ICON.play : ICON.pause;
    big.setAttribute('aria-label', p ? 'Play' : 'Pause');
    root.classList.toggle('playing', !p);
    if (started) {
      root.classList.remove('pulse');
      void root.offsetWidth;
      root.classList.add('pulse');
      clearTimeout(pulseTimer);
      pulseTimer = setTimeout(function () { root.classList.remove('pulse'); }, 700);
    }
    started = true;
  }
  var started = false, pulseTimer;
  function paint() {
    var d = video.duration || 0;
    var pct = d ? (video.currentTime / d) * 100 : 0;
    fill.style.width = pct + '%';
    knob.style.left = pct + '%';
    time.textContent = fmt(video.currentTime) + ' / ' + fmt(d);
    if (d && video.buffered.length) {
      var end = 0;
      for (var i = 0; i < video.buffered.length; i++) {
        if (video.buffered.start(i) <= video.currentTime + 0.5) end = Math.max(end, video.buffered.end(i));
      }
      buf.style.width = (end / d) * 100 + '%';
    }
  }
  function setVolIcon() {
    var m = video.muted || video.volume === 0;
    muteBtn.innerHTML = m ? ICON.mute : ICON.vol;
    vol.value = m ? 0 : video.volume;
    if (!video.muted) store('files-video-volume', video.volume);
  }

  video.addEventListener('play', setPlayIcons);
  video.addEventListener('pause', setPlayIcons);
  video.addEventListener('timeupdate', paint);
  video.addEventListener('progress', paint);
  video.addEventListener('loadedmetadata', paint);
  video.addEventListener('volumechange', setVolIcon);
  video.addEventListener('waiting', function () { root.classList.add('waiting'); });
  ['playing', 'canplay', 'seeked'].forEach(function (n) { video.addEventListener(n, function () { root.classList.remove('waiting'); }); });
  video.addEventListener('error', function () { root.classList.add('error'); root.classList.remove('waiting'); });
  video.addEventListener('ended', function () { root.classList.remove('playing'); });

  big.addEventListener('click', toggle);
  playBtn.addEventListener('click', toggle);
  video.addEventListener('click', toggle);
  video.addEventListener('dblclick', toggleFull);
  muteBtn.addEventListener('click', function () { video.muted = !video.muted; });
  vol.addEventListener('input', function () { video.muted = false; video.volume = Number(vol.value); store('files-video-volume', video.volume); });

  function fsElement() { return document.fullscreenElement || document.webkitFullscreenElement; }
  function toggleFull() {
    if (fsElement()) { (document.exitFullscreen || document.webkitExitFullscreen).call(document); }
    else {
      var r = root.requestFullscreen || root.webkitRequestFullscreen;
      if (r) r.call(root); else if (video.webkitEnterFullscreen) video.webkitEnterFullscreen();
    }
  }
  fullBtn.addEventListener('click', toggleFull);
  document.addEventListener('fullscreenchange', function () { fullBtn.innerHTML = fsElement() ? ICON.exit : ICON.full; });

  var dragging = false;
  function seekTo(ev) {
    var r = track.getBoundingClientRect();
    var f = Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width));
    if (video.duration) video.currentTime = f * video.duration;
  }
  seek.addEventListener('pointerdown', function (ev) {
    dragging = true; seek.classList.add('drag'); seek.setPointerCapture(ev.pointerId); seekTo(ev);
  });
  seek.addEventListener('pointermove', function (ev) { if (dragging) seekTo(ev); });
  seek.addEventListener('pointerup', function () { dragging = false; seek.classList.remove('drag'); });

  // Hovering the bar shows the frame at that spot, from a silent second copy of the video that only seeks (one jump at a time, always to the newest spot).
  var scrub = el('div', 'p-scrub');
  var sv = document.createElement('video');
  sv.muted = true; sv.playsInline = true; sv.preload = 'metadata'; sv.tabIndex = -1;
  var sl = el('span');
  scrub.setAttribute('aria-hidden', 'true');
  scrub.append(sv, sl);
  seek.appendChild(scrub);
  var canHover = window.matchMedia && window.matchMedia('(hover: hover)').matches;
  var want = null;
  function scrubGo() {
    if (want === null || sv.seeking || sv.readyState < 1) return;
    sv.currentTime = Math.min(want, Math.max(0, (sv.duration || video.duration || 0) - 0.05));
    want = null;
  }
  sv.addEventListener('loadedmetadata', function () {
    if (sv.videoWidth) sv.style.aspectRatio = sv.videoWidth + ' / ' + sv.videoHeight;
    scrubGo();
  });
  sv.addEventListener('seeked', function () { sv.classList.add('on'); scrubGo(); });
  seek.addEventListener('pointermove', function (ev) {
    if (!canHover || !video.duration || ev.pointerType === 'touch') return;
    var r = seek.getBoundingClientRect();
    var f = Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width));
    var t = Math.round(f * video.duration * 2) / 2;
    if (!sv.src) sv.src = video.currentSrc || video.src;
    scrub.style.left = Math.min(Math.max(f * r.width, 84), Math.max(84, r.width - 84)) + 'px';
    sl.textContent = fmt(t);
    scrub.classList.add('shown');
    want = t;
    scrubGo();
  });
  seek.addEventListener('pointerleave', function () { scrub.classList.remove('shown'); });

  function nudgeVolume(by) {
    var now = video.muted ? 0 : video.volume;
    var next = Math.round(Math.min(1, Math.max(0, now + by)) * 100) / 100;
    video.volume = next;
    video.muted = next === 0;
  }

  document.addEventListener('keydown', function (ev) {
    if (ev.target === vol || ev.ctrlKey || ev.metaKey || ev.altKey) return;
    var k = ev.key;
    if (k === ' ' || k === 'k') { ev.preventDefault(); toggle(); }
    else if (k === 'ArrowLeft') { ev.preventDefault(); skipBy(-5); }
    else if (k === 'ArrowRight') { ev.preventDefault(); skipBy(10); }
    else if (k === 'j') skipBy(-10);
    else if (k === 'l') skipBy(10);
    else if (k === ']' || k === '>') stepSpeed(1);
    else if (k === '[' || k === '<') stepSpeed(-1);
    else if (k === 'p' && !pipBtn.hidden) pip();
    else if (k === 'ArrowUp') { ev.preventDefault(); nudgeVolume(0.1); }
    else if (k === 'ArrowDown') { ev.preventDefault(); nudgeVolume(-0.1); }
    else if (k === 'f') toggleFull();
    else if (k === 'm') video.muted = !video.muted;
  });

  var idleTimer;
  function wake() {
    root.classList.remove('idle');
    clearTimeout(idleTimer);
    idleTimer = setTimeout(function () { root.classList.add('idle'); }, 2500);
  }
  ['mousemove', 'pointerdown', 'touchstart', 'keydown'].forEach(function (n) { root.addEventListener(n, wake, { passive: true }); });
  document.addEventListener('keydown', wake);
  // A link like .../movie.mp4#t=90 (or ?t=1m30s) starts playback at that moment.
  function startTime() {
    var raw = (location.hash.match(/[#&]t=([^&]+)/) || location.search.match(/[?&]t=([^&]+)/) || [])[1];
    if (!raw) return 0;
    var hms = raw.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s?)?$/i);
    if (hms && (hms[1] || hms[2] || hms[3])) return Number(hms[1] || 0) * 3600 + Number(hms[2] || 0) * 60 + Number(hms[3] || 0);
    var parts = raw.split(':').map(Number);
    if (parts.some(isNaN)) return 0;
    return parts.reduce(function (acc, n) { return acc * 60 + n; }, 0);
  }
  var start = startTime();
  if (start > 0) {
    var jump = function () { if (video.duration && start < video.duration) video.currentTime = start; };
    if (video.readyState >= 1) jump(); else video.addEventListener('loadedmetadata', jump, { once: true });
  }

  wake();
  paint();
  setVolIcon();

  // Link stats: one "play" per page, then how many distinct seconds were watched, so the owner sees how far people got.
  var pageId = '';
  for (var pi = 0; pi < 16; pi++) pageId += Math.floor(Math.random() * 16).toString(16);
  var seen = {};
  var watched = 0;
  var played = false;
  function report(kind) {
    var body = JSON.stringify({ e: kind, i: pageId, w: watched, n: Math.round(video.duration || 0) });
    try {
      if (navigator.sendBeacon && navigator.sendBeacon(location.pathname, new Blob([body], { type: 'text/plain' }))) return;
    } catch (e) { /* fall through */ }
    try { fetch(location.pathname, { method: 'POST', body: body, keepalive: true, headers: { 'Content-Type': 'text/plain' } }); } catch (e) { /* stats are best effort */ }
  }
  video.addEventListener('timeupdate', function () {
    if (video.paused) return;
    var s = Math.floor(video.currentTime);
    if (!seen[s]) { seen[s] = 1; watched++; }
  });
  video.addEventListener('play', function () {
    if (played) return;
    played = true;
    report('play');
  });
  setInterval(function () { if (played && !document.hidden) report('beat'); }, 30000);
  document.addEventListener('visibilitychange', function () { if (played && document.hidden) report('watch'); });
  window.addEventListener('pagehide', function () { if (played) report('watch'); });
})();
