(function () {
  var page = document.getElementById('upload-page');
  if (!page) return;
  var base = page.getAttribute('data-base');
  var chunk = Number(page.getAttribute('data-chunk')) || 8 * 1024 * 1024;
  var maxBytes = Number(page.getAttribute('data-max')) || Infinity;
  var closesAt = Number(page.getAttribute('data-closes'));
  var drop = document.getElementById('drop');
  var dropEmpty = document.getElementById('drop-empty');
  var input = document.getElementById('file');
  var countdown = document.getElementById('countdown');
  var approval = page.getAttribute('data-approval') === '1';

  // This browser's private id: it is how the page knows which uploaded files are yours without any sign-in.
  var guest = (function () {
    function make() {
      var b = new Uint8Array(16);
      crypto.getRandomValues(b);
      return Array.prototype.map.call(b, function (x) { return ('0' + x.toString(16)).slice(-2); }).join('');
    }
    try {
      var g = localStorage.getItem('guest-id');
      if (!/^[a-f0-9]{32}$/.test(g || '')) { g = make(); localStorage.setItem('guest-id', g); }
      return g;
    } catch (e) { return make(); }
  })();

  function fmtSize(n) {
    var u = ['B', 'KB', 'MB', 'GB'];
    var i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return (i ? n.toFixed(1) : n) + ' ' + u[i];
  }

  function tick() {
    var left = closesAt - Date.now();
    if (left <= 0) { countdown.textContent = 'This upload window has closed.'; return; }
    var m = Math.floor(left / 60000);
    var txt = m >= 1440 ? Math.floor(m / 1440) + ' day(s)' : m >= 60 ? Math.floor(m / 60) + ' h ' + (m % 60) + ' min' : Math.max(1, m) + ' min';
    countdown.textContent = 'Open for another ' + txt;
  }
  tick();
  setInterval(tick, 30000);

  function api(method, url, body) {
    var headers = { 'X-Guest': guest };
    if (body) headers['Content-Type'] = 'application/json';
    return fetch(base + url, {
      method: method,
      headers: headers,
      body: body ? JSON.stringify(body) : undefined
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) throw new Error(j.error || 'Something went wrong');
        return j;
      });
    });
  }

  // ---- Your uploads: what this browser has sent through the link, with a way to take a file back ----
  var mineHead = document.getElementById('mine-head');
  var mineList = document.getElementById('mine-list');
  var STATES = { live: 'Delivered', waiting: 'Waiting for the owner', approved: 'Accepted' };
  var TRASH = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/></svg>';

  function ago(ms) {
    var s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 60) return 'just now';
    var m = Math.round(s / 60);
    if (m < 60) return m + ' min ago';
    var h = Math.round(m / 60);
    if (h < 24) return h + ' h ago';
    var d = Math.round(h / 24);
    return d + ' day' + (d === 1 ? '' : 's') + ' ago';
  }

  var items = [];
  var hasMine = false;
  function showDrop() {
    // The uploads list takes over the drop area once there is something to show, and the prompt returns when it is empty.
    var busy = items.length > 0;
    dropEmpty.hidden = hasMine || busy;
    mineHead.hidden = !(hasMine || busy);
    drop.classList.toggle('has', hasMine || busy);
  }

  function renderMine(list) {
    hasMine = list.length > 0;
    showDrop();
    mineList.replaceChildren.apply(mineList, list.map(function (it) {
      var row = document.createElement('div');
      row.className = 'mine-row ' + it.state;
      var info = document.createElement('div');
      info.className = 'mine-info';
      var n = document.createElement('strong');
      n.textContent = it.name;
      var meta = document.createElement('span');
      meta.textContent = fmtSize(it.size) + ' \u00b7 ' + ago(it.at);
      info.append(n, meta);
      var badge = document.createElement('span');
      badge.className = 'badge ' + it.state;
      badge.textContent = STATES[it.state] || it.state;
      row.append(info, badge);
      if (it.state !== 'approved') {
        var del = document.createElement('button');
        del.type = 'button';
        del.className = 'mine-del';
        del.title = 'Remove this file';
        del.setAttribute('aria-label', 'Remove ' + it.name);
        del.innerHTML = TRASH;
        del.addEventListener('click', function () {
          if (!window.confirm('Remove \u201c' + it.name + '\u201d? The owner will no longer receive it.')) return;
          del.disabled = true;
          api('DELETE', '/api/mine/' + it.id).then(refreshMine, function (e) { del.disabled = false; window.alert(e.message); });
        });
        row.append(del);
      }
      return row;
    }));
  }

  function refreshMine() {
    return api('GET', '/api/mine').then(function (j) { renderMine(j.items || []); }, function () {});
  }
  refreshMine();
  setInterval(refreshMine, 60000);

  function sendChunk(id, offset, blob, onProgress, signal) {
    return new Promise(function (resolve, reject) {
      var x = new XMLHttpRequest();
      x.open('PUT', base + '/api/' + id + '?offset=' + offset);
      x.setRequestHeader('Content-Type', 'application/octet-stream');
      x.upload.onprogress = function (e) { if (e.lengthComputable) onProgress(e.loaded); };
      x.onload = function () {
        if (x.status >= 200 && x.status < 300) return resolve();
        var msg = 'Upload failed';
        try { msg = JSON.parse(x.responseText).error || msg; } catch (e) {}
        var err = new Error(msg); err.fatal = x.status !== 409 && x.status < 500; reject(err);
      };
      x.onerror = function () { reject(new Error('Network problem')); };
      x.onabort = function () { var err = new Error('Cancelled'); err.name = 'AbortError'; err.fatal = true; reject(err); };
      signal.addEventListener('abort', function () { x.abort(); });
      x.send(blob);
    });
  }

  async function uploadOne(file, onProgress, signal) {
    if (file.size > maxBytes) throw new Error('Larger than the ' + fmtSize(maxBytes) + ' limit');
    var created = await api('POST', '/api', { name: file.name, size: file.size });
    var offset = 0;
    var retries = 0;
    while (offset < file.size) {
      if (signal.aborted) { var gone = new Error('Cancelled'); gone.name = 'AbortError'; throw gone; }
      var end = Math.min(file.size, offset + chunk);
      try {
        await sendChunk(created.id, offset, file.slice(offset, end), function (loaded) {
          onProgress((offset + loaded) / file.size);
        }, signal);
        offset = end;
        retries = 0;
      } catch (e) {
        if (e.fatal || ++retries > 4) throw e;
        await new Promise(function (r) { setTimeout(r, 1000 * retries); });
        offset = (await api('GET', '/api/' + created.id)).received;
      }
    }
    return api('POST', '/api/' + created.id + '/complete', {});
  }

  // ---- Progress tray (bottom right), the same card the signed-in site uses ----
  var tray = document.getElementById('tray');
  var trayCount = document.getElementById('tray-count');
  var traySpeed = document.getElementById('tray-speed');
  var trayActions = document.getElementById('tray-actions');
  var trayList = document.getElementById('tray-list');
  var nextId = 1;
  var running = 0;
  // A browser keeps about six connections to one address; four uploads at once leaves room for the page's own requests.
  var MAX_PARALLEL = 4;
  var fadeTimer = 0;
  var goneTimer = 0;
  var SETTLED = { done: 1, cancelled: 1 };
  var ICON_X = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>';
  var ICON_RETRY = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/></svg>';

  function tinyButton(label, svg, onClick) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'tiny-btn';
    b.title = label;
    b.setAttribute('aria-label', label);
    b.innerHTML = svg;
    b.addEventListener('click', onClick);
    return b;
  }

  function textButton(label, onClick) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'tray-btn';
    b.textContent = label;
    b.addEventListener('click', onClick);
    return b;
  }

  function isBusy(i) { return i.status === 'queued' || i.status === 'uploading'; }

  function stateText(i) {
    if (i.status === 'queued') return 'Waiting';
    if (i.status === 'uploading') return Math.round(i.progress * 100) + '%';
    if (i.status === 'done') return approval ? 'Sent for review' : 'Done';
    if (i.status === 'cancelled') return 'Cancelled';
    return i.error || 'Failed';
  }

  function speedText() {
    var active = items.filter(function (x) { return x.status === 'uploading' && x.startedAt && x.progress > 0.02; });
    if (!active.length) return '';
    var speed = active.reduce(function (sum, i) { return sum + (i.progress * i.file.size) / Math.max((Date.now() - i.startedAt) / 1000, 0.5); }, 0);
    if (speed <= 0) return '';
    var remaining = items.filter(isBusy).reduce(function (sum, i) { return sum + (1 - i.progress) * i.file.size; }, 0);
    var left = remaining / speed;
    var rate = fmtSize(speed) + '/s';
    if (left < 3) return rate;
    return left < 90 ? rate + ' \u00b7 ' + Math.round(left) + 's left' : rate + ' \u00b7 ' + Math.round(left / 60) + ' min left';
  }

  function buildRow(i) {
    var row = document.createElement('div');
    var top = document.createElement('div');
    top.className = 'up-top';
    i.nameEl = document.createElement('span');
    i.nameEl.className = 'up-name';
    i.nameEl.textContent = i.file.name;
    i.nameEl.title = i.file.name;
    i.stateEl = document.createElement('span');
    i.stateEl.className = 'up-state';
    i.btnEl = document.createElement('span');
    i.btnEl.className = 'up-btns';
    top.append(i.nameEl, i.stateEl, i.btnEl);
    var bar = document.createElement('div');
    bar.className = 'bar';
    i.fill = document.createElement('i');
    bar.appendChild(i.fill);
    row.append(top, bar);
    i.row = row;
    return row;
  }

  function paintRow(i) {
    i.row.className = 'up ' + (i.status === 'error' ? 'error' : i.status);
    i.stateEl.textContent = stateText(i);
    i.fill.style.width = i.progress * 100 + '%';
    var btns = [];
    if (isBusy(i)) btns.push(tinyButton('Cancel ' + i.file.name, ICON_X, function () { cancelItem(i); }));
    if (i.status === 'error' || i.status === 'cancelled') {
      btns.push(tinyButton('Try ' + i.file.name + ' again', ICON_RETRY, function () { retryItem(i); }));
      btns.push(tinyButton('Remove ' + i.file.name + ' from this list', ICON_X, function () { removeItem(i); }));
    }
    i.btnEl.replaceChildren.apply(i.btnEl, btns);
  }

  function paintHead() {
    var busy = items.some(isBusy);
    var finished = items.filter(function (i) { return !isBusy(i); }).length;
    trayCount.textContent = finished + '/' + items.length + (busy ? ' uploaded' : ' finished');
    traySpeed.textContent = speedText();
    var errors = items.filter(function (i) { return i.status === 'error'; }).length;
    var actions = [];
    if (!busy) {
      if (errors && finished > errors) actions.push(textButton('Clear finished', function () { items = items.filter(function (i) { return i.status === 'error'; }).map(function (i) { return i; }); syncRows(); }));
      actions.push(textButton(errors ? 'Close' : 'Dismiss', function () { items = items.filter(isBusy); syncRows(); }));
    }
    trayActions.replaceChildren.apply(trayActions, actions);
  }

  // Newest activity first: a row moves to the top when it is added, starts, finishes or fails.
  function syncRows() {
    window.clearTimeout(fadeTimer);
    window.clearTimeout(goneTimer);
    tray.classList.remove('leaving');
    var keep = {};
    items.forEach(function (i) { keep[i.id] = true; });
    Array.prototype.slice.call(trayList.children).forEach(function (el) { if (!keep[el.getAttribute('data-id')]) el.remove(); });
    items.slice().sort(function (a, b) { return b.at - a.at || b.id - a.id; }).forEach(function (i, n) {
      if (!i.row) { buildRow(i).setAttribute('data-id', i.id); }
      if (trayList.children[n] !== i.row) trayList.insertBefore(i.row, trayList.children[n] || null);
      paintRow(i);
    });
    tray.hidden = items.length === 0;
    paintHead();
    showDrop();
    // A few seconds after the last file lands the card fades away. Errors keep it open so they can be read.
    if (items.length && items.every(function (i) { return SETTLED[i.status]; })) {
      fadeTimer = window.setTimeout(function () { tray.classList.add('leaving'); }, 3000);
      goneTimer = window.setTimeout(function () { items = []; syncRows(); }, 3600);
    }
  }

  function setStatus(i, status, extra) {
    if (i.status !== status) i.at = Date.now();
    i.status = status;
    if (extra) for (var k in extra) i[k] = extra[k];
    syncRows();
  }

  function cancelItem(i) {
    if (i.ctrl) i.ctrl.abort();
    else setStatus(i, 'cancelled');
  }
  function retryItem(i) { i.progress = 0; i.error = ''; setStatus(i, 'queued'); next(); }
  function removeItem(i) { items = items.filter(function (x) { return x !== i; }); syncRows(); }

  function next() {
    var queued = items.filter(function (x) { return x.status === 'queued'; }).sort(function (a, b) { return a.id - b.id; });
    while (running < MAX_PARALLEL && queued.length) start(queued.shift());
  }

  function start(i) {
    running++;
    i.ctrl = new AbortController();
    i.startedAt = Date.now();
    setStatus(i, 'uploading');
    uploadOne(i.file, function (f) {
      i.progress = f;
      i.stateEl.textContent = stateText(i);
      i.fill.style.width = f * 100 + '%';
      traySpeed.textContent = speedText();
    }, i.ctrl.signal).then(function () {
      i.progress = 1;
      setStatus(i, 'done');
      refreshMine();
    }, function (e) {
      if (e.name === 'AbortError') setStatus(i, 'cancelled');
      else setStatus(i, 'error', { error: e.message });
    }).then(function () {
      i.ctrl = null;
      running--;
      next();
    });
  }

  function addFiles(files) {
    Array.prototype.forEach.call(files, function (file) {
      items.push({ id: nextId++, file: file, status: 'queued', progress: 0, error: '', at: Date.now() });
    });
    syncRows();
    next();
  }

  window.addEventListener('beforeunload', function (e) {
    if (items.some(isBusy)) { e.preventDefault(); e.returnValue = ''; }
  });

  // ---- Picking and dropping: anywhere on the page counts ----
  var veil = document.getElementById('veil');
  var depth = 0;
  function hasFiles(e) { return !!(e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types || [], 'Files') >= 0); }

  dropEmpty.addEventListener('click', function () { input.click(); });
  document.getElementById('add').addEventListener('click', function () { input.click(); });
  input.addEventListener('change', function () { addFiles(input.files); input.value = ''; });
  window.addEventListener('dragenter', function (e) { if (!hasFiles(e)) return; e.preventDefault(); depth++; veil.hidden = false; });
  window.addEventListener('dragover', function (e) { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener('dragleave', function (e) { if (!hasFiles(e)) return; depth = Math.max(0, depth - 1); if (depth === 0) veil.hidden = true; });
  window.addEventListener('drop', function (e) {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    veil.hidden = true;
    addFiles(e.dataTransfer.files);
  });
})();
