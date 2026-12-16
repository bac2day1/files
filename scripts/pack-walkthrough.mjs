// Builds server/assets/walkthrough.html: the guide that every new person finds in their home folder.
// It must stand alone, so the screenshots (which sit next to docs/walkthrough.html) are left out.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SOURCE = path.join(root, 'docs', 'walkthrough.html');
export const TARGET = path.join(root, 'server', 'assets', 'walkthrough.html');

const HIDE_EMPTY = '<style>.shots2:not(:has(img)){display:none}.vis:not(:has(img)):not(:has(.note)){display:none}</style>';

function embedComparison(html) {
  return html.replace(/src="(screenshots\/lake-(?:before|after)\.jpg)"/g, (_, file) =>
    `src="data:image/jpeg;base64,${fs.readFileSync(path.join(root, 'docs', file)).toString('base64')}"`);
}

export function pack(html) {
  return embedComparison(html.replace(/<img\b[^>]*\bclass="shot[^"]*"[^>]*>/g, '')).replace('</head>', `${HIDE_EMPTY}\n</head>`);
}

// docs/sizzle.html: just the hero reel and "Run it yourself", cut from the walkthrough so the two never drift.
export const SIZZLE = path.join(root, 'docs', 'sizzle.html');

function cut(html, start, end) {
  const a = html.indexOf(start);
  const b = a < 0 ? -1 : html.indexOf(end, a + start.length);
  if (b < 0) throw new Error(`walkthrough.html no longer has ${start} … ${end}; update scripts/pack-walkthrough.mjs`);
  return html.slice(a, b).trimEnd();
}

const COPY = `(function(){var b=document.getElementById('copyRecipe'),r=document.getElementById('recipe');if(!b||!r)return;
b.onclick=function(){var t=r.innerText,label='Copy all instructions',fail=function(){b.textContent='Select the text and copy it by hand'};
if(!navigator.clipboard||!navigator.clipboard.writeText)return fail();
navigator.clipboard.writeText(t).then(function(){b.textContent='Copied ✓';setTimeout(function(){b.textContent=label},2000)},fail)}})();`;

export function sizzle(html) {
  const head = cut(html, '<!doctype html>', '</head>')
    .replace(/<title>[^<]*<\/title>/, '<title>Files · Your own cloud drive</title>')
    .replace(/(<meta name="description" content=")[^"]*/, '$1See Files in action: enhance photos, edit documents and share from a drive on your own hardware.');
  const hero = cut(html, '<div class="r-hero">', '<section class="area" id="tour">');
  const run = cut(html, '<section class="area" id="run">', '<h2 id="explorer"').replace(' (match the cards above)', '');
  const reel = html.match(/<script>\s*\/\* Sizzle reel[\s\S]*?<\/script>/);
  if (!reel) throw new Error('walkthrough.html no longer has the sizzle reel script; update scripts/pack-walkthrough.mjs');
  return `${head}
<style>main.sz{margin:0 auto}</style>
</head>
<body>
<main class="sz">
  ${embedComparison(hero)}

  ${run}

  <footer>Source: <a href="https://github.com/bac2day1/files">github.com/bac2day1/files</a></footer>
</main>
<script>
${COPY}
</script>
${reel[0]}
</body>
</html>
`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // The Docker build leaves docs/ out; the committed copy is used there.
  if (fs.existsSync(SOURCE)) {
    const html = fs.readFileSync(SOURCE, 'utf8');
    fs.writeFileSync(TARGET, pack(html));
    fs.writeFileSync(SIZZLE, sizzle(html));
  }
}
