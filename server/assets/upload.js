(function () {
  var page = document.getElementById('upload-page');
  if (!page) return;
  var base = page.getAttribute('data-base');
  var chunk = Number(page.getAttribute('data-chunk')) || 8 * 1024 * 1024;
  var maxBytes = Number(page.getAttribute('data-max')) || Infinity;
  var closesAt = Number(page.getAttribute('data-closes'));
  var drop = document.getElementById('drop');
  var input = document.getElementById('file');
  var list = document.getElementById('list');
  var countdown = document.getElementById('countdown');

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
    return fetch(base + url, {
      method: method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) throw new Error(j.error || 'Something went wrong');
        return j;
      });
    });
  }

  function sendChunk(id, offset, blob, onProgress) {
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
      x.send(blob);
    });
  }

  async function uploadOne(file, ui) {
    if (file.size > maxBytes) throw new Error('Larger than the ' + fmtSize(maxBytes) + ' limit');
    var created = await api('POST', '/api', { name: file.name, size: file.size });
    var offset = 0;
    var retries = 0;
    while (offset < file.size) {
      var end = Math.min(file.size, offset + chunk);
      try {
        await sendChunk(created.id, offset, file.slice(offset, end), function (loaded) {
          ui.set((offset + loaded) / file.size, Math.round(((offset + loaded) / file.size) * 100) + '%');
        });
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

  function makeRow(name) {
    var row = document.createElement('div');
    row.className = 'up';
    var top = document.createElement('div');
    top.className = 'top';
    var n = document.createElement('span');
    n.textContent = name;
    var state = document.createElement('span');
    state.className = 'state';
    state.textContent = 'Waiting…';
    top.append(n, state);
    var bar = document.createElement('div');
    bar.className = 'bar';
    var fill = document.createElement('i');
    bar.appendChild(fill);
    row.append(top, bar);
    list.prepend(row);
    // Newest activity first: a row moves to the top when it starts, finishes or fails.
    function bump() { if (list.firstChild !== row) list.prepend(row); }
    return {
      start: function () { bump(); fill.style.width = '0%'; state.textContent = 'Uploading…'; },
      set: function (f, text) { fill.style.width = f * 100 + '%'; state.textContent = text; },
      done: function () { bump(); row.classList.add('done'); fill.style.width = '100%'; state.textContent = 'Done'; },
      fail: function (m) { bump(); row.classList.add('err'); state.textContent = m; }
    };
  }

  var queue = Promise.resolve();
  var pending = 0;
  var failed = 0;
  var thanks = document.getElementById('thanks');
  function addFiles(files) {
    thanks.hidden = true;
    Array.prototype.forEach.call(files, function (file) {
      var ui = makeRow(file.name);
      pending++;
      queue = queue.then(function () {
        ui.start();
        return uploadOne(file, ui).then(ui.done, function (e) { failed++; ui.fail(e.message); }).then(function () {
          if (--pending === 0 && failed === 0) thanks.hidden = false;
          if (pending === 0) failed = 0;
        });
      });
    });
  }

  drop.addEventListener('click', function () { input.click(); });
  drop.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } });
  input.addEventListener('change', function () { addFiles(input.files); input.value = ''; });
  ['dragenter', 'dragover'].forEach(function (n) { drop.addEventListener(n, function (e) { e.preventDefault(); drop.classList.add('over'); }); });
  ['dragleave', 'drop'].forEach(function (n) { drop.addEventListener(n, function (e) { e.preventDefault(); drop.classList.remove('over'); }); });
  drop.addEventListener('drop', function (e) { if (e.dataTransfer) addFiles(e.dataTransfer.files); });
  window.addEventListener('dragover', function (e) { e.preventDefault(); });
  window.addEventListener('drop', function (e) { e.preventDefault(); });
})();
