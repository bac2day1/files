import type { SearchHit } from './api';

export interface Seg {
  t: string;
  m: boolean;
  first?: boolean;
}

export interface Excerpt {
  segs: Seg[];
  /** false when none of the words could be found, so the excerpt is just the top of the file */
  found: boolean;
  cutStart: boolean;
  cutEnd: boolean;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Words to look for, best first: what the search itself highlighted, then the typed words. */
export function needlesFor(snippet: SearchHit['snippet'], query: string): string[] {
  const out: string[] = [];
  const add = (w: string) => {
    const t = w.trim();
    if (t.length >= 2 && !out.some((o) => o.toLowerCase() === t.toLowerCase())) out.push(t);
  };
  for (const s of snippet ?? []) if (s.m) add(s.t);
  for (const w of query.split(/\s+/)) add(w.replace(/^["']+|["']+$/g, ''));
  return out;
}

/** A readable window of lines around the first place any of the words appears, with every occurrence marked. */
export function excerptAround(text: string, needles: string[], opts: { before?: number; after?: number; maxChars?: number } = {}): Excerpt {
  const before = opts.before ?? 3;
  const after = opts.after ?? 10;
  const maxChars = opts.maxChars ?? 1600;
  const words = needles.filter((n) => n.length > 0);

  let pos = -1;
  for (const w of words) {
    pos = text.search(new RegExp(escape(w), 'i'));
    if (pos >= 0) break;
  }

  const lines = text.split('\n');
  let first = 0;
  if (pos >= 0) first = Math.max(0, text.slice(0, pos).split('\n').length - 1 - before);
  const last = Math.min(lines.length, (pos >= 0 ? first + before : 0) + after + 1);
  let body = lines.slice(first, last).join('\n');
  let cutStart = first > 0;
  let cutEnd = last < lines.length;

  if (body.length > maxChars) {
    const local = words.length ? Math.max(0, body.search(new RegExp(words.map(escape).join('|'), 'i'))) : 0;
    const from = Math.max(0, Math.min(local - Math.floor(maxChars / 3), body.length - maxChars));
    if (from > 0) cutStart = true;
    body = body.slice(from, from + maxChars);
    cutEnd = true;
  }

  const found = pos >= 0;
  if (!found || words.length === 0) return { segs: [{ t: body, m: false }], found, cutStart, cutEnd };

  const re = new RegExp(words.map(escape).join('|'), 'gi');
  const segs: Seg[] = [];
  let last2 = 0;
  let firstMark = true;
  for (const m of body.matchAll(re)) {
    if (m[0].length === 0) continue;
    if (m.index > last2) segs.push({ t: body.slice(last2, m.index), m: false });
    segs.push({ t: m[0], m: true, first: firstMark });
    firstMark = false;
    last2 = m.index + m[0].length;
  }
  if (last2 < body.length) segs.push({ t: body.slice(last2), m: false });
  return { segs, found, cutStart, cutEnd };
}
