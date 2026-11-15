export function esc(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

// Stamped on asset links so a browser holding an old copy fetches the new one at once.
let assetVersion = '';
export function setAssetVersion(version: string) {
  assetVersion = version ? `?v=${version}` : '';
}

function layout(title: string, body: string, opts: { bodyClass?: string; script?: string } = {}): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${esc(title)}</title>
<link rel="stylesheet" href="/_assets/style.css${assetVersion}">
</head>
<body${opts.bodyClass ? ` class="${opts.bodyClass}"` : ''}>
${body}
${opts.script ? `<script src="/_assets/${opts.script}${assetVersion}"></script>` : ''}
</body>
</html>`;
}

export function messagePage(title: string, text: string): string {
  return layout(title, `<main class="msg"><h1>${esc(title)}</h1><p>${esc(text)}</p></main>`);
}

export interface ListEntry {
  name: string;
  isDir: boolean;
  size: number;
  mtime: number;
}

export interface Crumb {
  name: string;
  href: string;
}

function fmtSize(n: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${i === 0 ? n : n.toFixed(1)} ${units[i]}`;
}

function iconFor(entry: ListEntry): string {
  if (entry.isDir) return '📁';
  const ext = entry.name.split('.').pop()?.toLowerCase() ?? '';
  if (['mp4', 'webm'].includes(ext)) return '🎬';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg', 'ico'].includes(ext)) return '🖼️';
  if (['html', 'htm'].includes(ext)) return '🌐';
  return '📄';
}

export function listingPage(title: string, crumbs: Crumb[], entries: ListEntry[], zipHref?: string): string {
  const trail = crumbs
    .map((c, i) => (i === crumbs.length - 1 ? `<span>${esc(c.name)}</span>` : `<a href="${esc(c.href)}">${esc(c.name)}</a>`))
    .join('<span class="sep">/</span>');
  const rows = entries
    .map((e) => {
      const href = `./${encodeURIComponent(e.name)}${e.isDir ? '/' : ''}`;
      const date = new Date(e.mtime).toISOString().slice(0, 10);
      return `<div class="row"><span class="icon">${iconFor(e)}</span><a class="name" href="${href}">${esc(e.name)}</a><span class="meta date">${date}</span>${
        e.isDir ? '<span class="meta"></span>' : `<span class="meta">${fmtSize(e.size)} · <a class="dl" href="${href}?download=1">Download</a></span>`
      }</div>`;
    })
    .join('');
  return layout(
    title,
    `<main class="wrap"><h1>${esc(title)}</h1>${
      crumbs.length > 1 ? `<div class="crumbs">${trail}</div>` : '<div class="crumbs"></div>'
    }${zipHref && entries.length ? `<p><a class="zipbtn" href="${esc(zipHref)}">Download everything here as a ZIP</a></p>` : ''}<div class="card">${
      rows || '<div class="empty">This folder is empty.</div>'
    }</div></main>`,
  );
}

export function playerPage(fileName: string): string {
  const name = encodeURIComponent(fileName);
  const src = `${name}?raw=1`;
  return layout(
    fileName,
    `<div class="player" id="player" data-title="${esc(fileName)}" data-download="${esc(`${name}?download=1`)}"><video id="v" src="${esc(src)}" controls preload="metadata" playsinline></video></div>`,
    { bodyClass: 'player-page', script: 'player.js' },
  );
}

const TYPE_GROUPS: { title: string; items: [label: string, exts: string[]][] }[] = [
  {
    title: 'Documents',
    items: [
      ['PDF', ['pdf']],
      ['Word', ['docx']],
      ['Text', ['txt']],
      ['Markdown', ['md']],
      ['Log', ['log']],
    ],
  },
  {
    title: 'Data',
    items: [
      ['CSV', ['csv']],
      ['JSON', ['json']],
    ],
  },
  {
    title: 'Pictures',
    items: [
      ['PNG', ['png']],
      ['JPEG', ['jpg', 'jpeg']],
      ['GIF', ['gif']],
      ['WebP', ['webp']],
      ['AVIF', ['avif']],
      ['HEIC', ['heic', 'heif']],
      ['Paint.NET', ['pdn']],
    ],
  },
  {
    title: 'Video',
    items: [
      ['MP4', ['mp4']],
      ['WebM', ['webm']],
    ],
  },
  {
    title: 'Web and code',
    items: [
      ['HTML', ['html', 'htm']],
      ['CSS', ['css']],
      ['JavaScript', ['js']],
      ['SVG', ['svg']],
      ['Icon', ['ico']],
    ],
  },
];

/** Sorts the accepted file extensions into tidy groups for the upload page. Anything unrecognised lands in "Other". */
export function groupTypes(extensions: string[]): { title: string; chips: { label: string; exts: string[] }[] }[] {
  const allowed = new Set(extensions);
  const used = new Set<string>();
  const out: { title: string; chips: { label: string; exts: string[] }[] }[] = [];
  for (const g of TYPE_GROUPS) {
    const chips = g.items
      .map(([label, exts]) => ({ label, exts: exts.filter((e) => allowed.has(e)) }))
      .filter((c) => c.exts.length > 0);
    chips.forEach((c) => c.exts.forEach((e) => used.add(e)));
    if (chips.length) out.push({ title: g.title, chips });
  }
  const rest = extensions.filter((e) => !used.has(e));
  if (rest.length) out.push({ title: 'Other', chips: rest.map((e) => ({ label: e.toUpperCase(), exts: [e] })) });
  return out;
}

export function uploadPage(opts: {
  folderName: string;
  label: string;
  message?: string;
  approval?: boolean;
  base: string;
  chunkSize: number;
  maxFileBytes: number;
  closesAt: number;
  extensions: string[];
}): string {
  const heading = opts.label || `Upload to ${opts.folderName}`;
  const groups = groupTypes(opts.extensions)
    .map(
      (g) =>
        `<div class="tg"><div class="tg-title">${esc(g.title)}</div><div class="chips">${g.chips
          .map((c) => `<span class="chip" title="${esc(c.exts.map((e) => `.${e}`).join(', '))}">${esc(c.label)}<small>${esc(c.exts.map((e) => `.${e}`).join(' '))}</small></span>`)
          .join('')}</div></div>`,
    )
    .join('');
  const accept = opts.extensions.map((e) => `.${e}`).join(',');
  return layout(
    heading,
    `<main class="wrap" id="upload-page" data-base="${esc(opts.base)}" data-chunk="${opts.chunkSize}" data-max="${opts.maxFileBytes}" data-closes="${opts.closesAt}" data-approval="${opts.approval ? '1' : '0'}">
<h1>${esc(heading)}</h1>
${opts.message ? `<p class="note">${esc(opts.message)}</p>` : ''}
<div class="crumbs" id="countdown"></div>
<div class="drop" id="drop" tabindex="0" role="button"><strong>Drop files here</strong>or click to choose</div>
<section class="types" aria-label="Accepted file types">
<div class="types-head"><strong>What you can upload</strong><span>Up to ${fmtSize(opts.maxFileBytes)} each</span></div>
${groups}
</section>
${opts.approval ? '<div class="hint">The owner looks over uploads before they are added.</div>' : ''}
<div class="uploads" id="list"></div>
<section class="mine" id="mine" aria-label="Your uploads" hidden>
<div class="mine-head"><strong>Your uploads</strong><span>Only visible on this device while the link is open</span></div>
<div id="mine-list"></div>
</section>
<div class="thanks" id="thanks" hidden><strong>All done, thank you!</strong><span>${opts.approval ? 'Your files were sent for the owner to review.' : 'Your files were delivered.'}</span></div>
<input type="file" id="file" multiple hidden accept="${esc(accept)}">
</main>`,
    { script: 'upload.js' },
  );
}
