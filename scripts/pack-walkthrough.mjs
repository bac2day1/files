// Builds server/assets/walkthrough.html: the guide that every new person finds in their home folder.
// It must stand alone, so the screenshots (which sit next to docs/walkthrough.html) are left out.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SOURCE = path.join(root, 'docs', 'walkthrough.html');
export const TARGET = path.join(root, 'server', 'assets', 'walkthrough.html');

const HIDE_EMPTY = '<style>.shots2:not(:has(img)){display:none}.vis:not(:has(img)):not(:has(.note)){display:none}</style>';

export function pack(html) {
  return html.replace(/<img\b[^>]*\bclass="shot[^"]*"[^>]*>/g, '').replace('</head>', `${HIDE_EMPTY}\n</head>`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // The Docker build leaves docs/ out; the committed copy is used there.
  if (fs.existsSync(SOURCE)) fs.writeFileSync(TARGET, pack(fs.readFileSync(SOURCE, 'utf8')));
}
