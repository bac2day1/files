import fs from 'node:fs';
import type { Config } from './config.js';
import { docxText } from './docx.js';
import { kindOf, type Kind } from './kinds.js';
import { extOf } from './paths.js';
import { canTag, type PhotoMetadata } from './photoMetadata.js';
import { walkFiles } from './tree.js';

/*
 * Search that runs entirely on this machine. Two engines share one index:
 *  - "words": file names plus the words inside text files, with typo and word-start tolerance.
 *  - "meaning": a small on-device model that learns which words appear near each other in YOUR library,
 *    plus a hand-made list of everyday synonyms. It is lightweight on purpose; it is not a large language model.
 */

const MAX_FILE_TEXT = 1024 * 1024;
const MAX_DOCX_TEXT = 10 * 1024 * 1024;
const MAX_TOTAL_TEXT = 24 * 1024 * 1024;
const TEXT_EXTS = new Set(['txt', 'md', 'csv', 'json', 'log', 'xml', 'html', 'htm', 'css', 'js', 'svg']);
const MARKUP_EXTS = new Set(['html', 'htm', 'svg']);
const DIM = 192;
const WINDOW = 2;
const LEARN_MIN = 3;
const LEARN_COSINE = 0.5;

const STOP = new Set(
  'a an and are as at be but by for from has have he her his i in is it its of on or she that the their them they this to was we were what when where which who will with you your not no do does did so if then than there these those been being am our us me my'.split(
    ' ',
  ),
);

const SYNONYM_GROUPS = [
  'car automobile vehicle auto sedan',
  'photo picture image pic snapshot photograph',
  'video movie film clip recording footage',
  'song music audio track tune',
  'doc document paper file report',
  'money cash payment price cost fee budget invoice bill',
  'job work career employment position role',
  'home house apartment residence property',
  'trip travel vacation holiday journey flight',
  'meeting call appointment conference sync',
  'plan schedule agenda roadmap timeline',
  'error bug issue problem fault failure crash',
  'big large huge giant enormous',
  'small little tiny mini compact',
  'fast quick rapid speedy',
  'buy purchase order acquire',
  'delete remove erase discard trash',
  'start begin launch kickoff',
  'end finish complete conclude finale',
  'friend buddy pal mate',
  'kid child children baby infant',
  'doctor physician medic clinic hospital health medical',
  'food meal recipe dinner lunch breakfast cooking',
  'pet dog cat puppy kitten animal',
  'password login credential secret passcode',
  'contract agreement deal terms',
  'team group crew staff squad',
  'game play gaming level quest',
  'design layout mockup sketch wireframe',
  'note memo reminder jot',
  'tax taxes irs return',
  'wedding marriage bride groom ceremony',
  'birthday party celebration anniversary',
  'school class course lesson university college',
  'email mail message letter',
  'phone mobile cell smartphone',
  'resume cv profile biography',
  'story tale narrative script',
  'idea concept thought proposal pitch',
];

export const normalise = (s: string) => s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

export function tokenize(text: string): string[] {
  return normalise(text)
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length >= 2 && t.length <= 40);
}

/** Splits "myHolidayPlan_v2" style names into separate words too. */
function nameTokens(name: string): string[] {
  const spaced = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  return tokenize(spaced);
}

export function stem(t: string): string {
  if (t.length <= 4) return t;
  for (const suf of ['ing', 'edly', 'ed', 'es', 'ly', 's']) {
    if (t.endsWith(suf) && t.length - suf.length >= 3) return t.slice(0, -suf.length);
  }
  return t;
}

function hash32(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

function within1(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (a.length === b.length) {
    if (a.slice(i + 1) === b.slice(i + 1)) return true;
    return a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2);
  }
  return a.length > b.length ? a.slice(i + 1) === b.slice(i) : b.slice(i + 1) === a.slice(i);
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function stripMarkup(text: string): string {
  return text
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;|&amp;|&lt;|&gt;|&quot;|&#39;/g, ' ');
}

interface Doc {
  path: string;
  name: string;
  dir: string;
  kind: Kind;
  size: number;
  mtime: number;
  nameWords: string[];
  nameLower: string;
  people?: string;
  tags?: string;
  text?: string;
  textLower?: string;
  tf?: Map<string, number>;
  len: number;
  stf?: Map<string, number>;
}

export interface Snippet {
  t: string;
  m: boolean;
}

export interface Hit {
  path: string;
  dir: string;
  name: string;
  type: 'file' | 'dir';
  kind: Kind | 'folder';
  size: number;
  mtime: number;
  score: number;
  via: 'name' | 'words' | 'meaning';
  /**
   * How well it matches, in plain terms. strong: the name holds the whole search, or every word/phrase appears as written.
   * good: every word found, some through close spellings or word starts. possible: found only by similar meaning or by part of the question.
   */
  strength: Strength;
  snippet?: Snippet[];
}

export type Strength = 'strong' | 'good' | 'possible';
const RANK: Record<Strength, number> = { strong: 3, good: 2, possible: 1 };

export type SearchMode = 'exact' | 'smart';

interface Scored {
  doc: Doc;
  score: number;
  via: Hit['via'];
  strength: Strength;
  snippet?: Snippet[];
}

export class SearchIndex {
  private docs = new Map<string, Doc>();
  private folders = new Set<string>();
  private inverted = new Map<string, Map<string, number>>();
  private avgLen = 1;
  private stemInv = new Map<string, Map<string, number>>();
  private ctx = new Map<string, Float32Array>();
  private ctxCount = new Map<string, number>();
  private ctxNorm = new Map<string, number>();
  private idxVecs = new Map<string, [number, number][]>();
  private groupOf = new Map<string, number>();
  private groupMembers: string[][] = [];
  private dirty = true;
  private textChanged = true;
  private running: Promise<void> | null = null;
  private skippedText = 0;
  private lastBuilt = 0;

  constructor(private config: Config, private photoLabels?: () => Map<string, string>, private metadata?: PhotoMetadata) {
    SYNONYM_GROUPS.forEach((g, i) => {
      const members = [...new Set(g.split(' ').map(stem))];
      this.groupMembers[i] = members;
      for (const w of members) this.groupOf.set(w, i);
    });
  }

  markDirty() {
    this.dirty = true;
  }

  status() {
    let textFiles = 0;
    for (const d of this.docs.values()) if (d.text !== undefined) textFiles++;
    return {
      files: this.docs.size,
      textFiles,
      skippedLargeOrFull: this.skippedText,
      indexing: this.running !== null,
      lastBuilt: this.lastBuilt,
      engine: 'on-device' as const,
    };
  }

  /** Brings the index up to date. Only changed files are re-read. */
  async refresh(): Promise<void> {
    if (this.running) return this.running;
    if (!this.dirty && this.lastBuilt) return;
    this.dirty = false;
    this.running = this.build()
      .catch(() => {
        this.dirty = true;
      })
      .finally(() => {
        this.running = null;
      });
    return this.running;
  }

  private async build() {
    const files = await walkFiles(this.config.filesDir, { maxFiles: 200_000 }).catch(() => []);
    const labels = this.photoLabels?.();
    const seen = new Set<string>();
    const folders = new Set<string>();
    let totalText = 0;
    this.skippedText = 0;
    for (const d of this.docs.values()) if (d.text) totalText += d.text.length;

    for (const f of files) {
      seen.add(f.rel);
      const parts = f.rel.split('/');
      for (let i = 1; i < parts.length; i++) folders.add(parts.slice(0, i).join('/'));
      const existing = this.docs.get(f.rel);
      const names = labels?.get(f.rel);
      const sameFile = existing && existing.size === f.size && existing.mtime === f.mtime;
      if (sameFile && existing.people === names) continue;
      if (existing?.text) totalText -= existing.text.length;
      const name = parts.at(-1)!;
      const ext = extOf(name);
      const doc: Doc = {
        path: f.rel,
        name,
        dir: parts.slice(0, -1).join('/'),
        kind: kindOf(name),
        size: f.size,
        mtime: f.mtime,
        nameWords: nameTokens(name),
        nameLower: normalise(name),
        len: 0,
      };
      if (doc.kind === 'image' && ext !== 'svg') {
        doc.people = names;
        if (sameFile) doc.tags = existing.tags;
        else if (this.metadata && canTag(name)) {
          try {
            doc.tags = (await this.metadata.tags(f.abs)).join(' ').slice(0, 8192);
          } catch (error) {
            console.error('Cannot index image tags', error);
          }
        }
        const text = [names, doc.tags].filter(Boolean).join(' ');
        if (text) {
          doc.text = text;
          doc.textLower = normalise(text);
          totalText += text.length;
        }
      }
      if (TEXT_EXTS.has(ext)) {
        if (f.size > MAX_FILE_TEXT || totalText + f.size > MAX_TOTAL_TEXT) {
          this.skippedText++;
        } else {
          const raw = await fs.promises.readFile(f.abs).catch(() => null);
          if (raw && !raw.subarray(0, 4096).includes(0)) {
            let text = raw.toString('utf8');
            if (MARKUP_EXTS.has(ext)) text = stripMarkup(text);
            doc.text = text;
            doc.textLower = normalise(text);
            totalText += text.length;
          }
        }
      }
      if (ext === 'docx' && f.size <= MAX_DOCX_TEXT && totalText < MAX_TOTAL_TEXT) {
        const text = await fs.promises
          .readFile(f.abs)
          .then((raw) => docxText(raw))
          .catch(() => '');
        if (text) {
          const clipped = text.slice(0, MAX_FILE_TEXT);
          doc.text = clipped;
          doc.textLower = normalise(clipped);
          totalText += clipped.length;
        }
      }
      if (existing?.text !== doc.text) this.textChanged = true;
      this.docs.set(f.rel, doc);
      if (this.docs.size % 200 === 0) await new Promise((r) => setImmediate(r));
    }
    for (const key of [...this.docs.keys()]) {
      if (!seen.has(key)) {
        if (this.docs.get(key)?.text) this.textChanged = true;
        this.docs.delete(key);
      }
    }
    this.folders = folders;
    if (this.textChanged) {
      await this.rebuildWords();
      await this.rebuildMeaning();
      this.textChanged = false;
    }
    this.lastBuilt = Date.now();
  }

  private async rebuildWords() {
    this.inverted.clear();
    this.stemInv.clear();
    let total = 0;
    let n = 0;
    for (const d of this.docs.values()) {
      if (d.text === undefined) {
        d.tf = undefined;
        d.stf = undefined;
        d.len = 0;
        continue;
      }
      const tf = new Map<string, number>();
      const stf = new Map<string, number>();
      const tokens = tokenize(d.text);
      for (const t of tokens) {
        tf.set(t, (tf.get(t) ?? 0) + 1);
        if (!STOP.has(t)) {
          const s = stem(t);
          stf.set(s, (stf.get(s) ?? 0) + 1);
        }
      }
      d.tf = tf;
      d.stf = stf;
      for (const [s, c] of stf) {
        let m = this.stemInv.get(s);
        if (!m) this.stemInv.set(s, (m = new Map()));
        m.set(d.path, c);
      }
      d.len = tokens.length;
      total += tokens.length;
      n++;
      for (const [t, c] of tf) {
        let m = this.inverted.get(t);
        if (!m) this.inverted.set(t, (m = new Map()));
        m.set(d.path, c);
      }
    }
    this.avgLen = n ? Math.max(1, total / n) : 1;
  }

  // ---- meaning engine ----

  private indexVec(term: string): [number, number][] {
    let v = this.idxVecs.get(term);
    if (v) return v;
    let s = hash32(term) || 1;
    v = [];
    for (let i = 0; i < 6; i++) {
      s ^= s << 13;
      s >>>= 0;
      s ^= s >>> 17;
      s ^= s << 5;
      s >>>= 0;
      v.push([s % DIM, (s >>> 8) & 1 ? 1 : -1]);
    }
    this.idxVecs.set(term, v);
    return v;
  }

  /** Learns, from the library itself, which words show up in similar surroundings. */
  private async rebuildMeaning() {
    this.ctx.clear();
    this.ctxCount.clear();
    this.ctxNorm.clear();
    let counter = 0;
    for (const d of this.docs.values()) {
      if (d.text === undefined) continue;
      const stems = tokenize(d.text).filter((t) => !STOP.has(t)).map(stem);
      for (let i = 0; i < stems.length; i++) {
        const t = stems[i]!;
        let c = this.ctx.get(t);
        if (!c) this.ctx.set(t, (c = new Float32Array(DIM)));
        this.ctxCount.set(t, (this.ctxCount.get(t) ?? 0) + 1);
        for (let j = Math.max(0, i - WINDOW); j <= Math.min(stems.length - 1, i + WINDOW); j++) {
          if (j === i) continue;
          for (const [pos, sign] of this.indexVec(stems[j]!)) c[pos]! += sign;
        }
      }
      if (++counter % 25 === 0) await new Promise((r) => setImmediate(r));
    }
    for (const [t, c] of this.ctx) {
      let n = 0;
      for (let i = 0; i < DIM; i++) n += c[i]! * c[i]!;
      this.ctxNorm.set(t, Math.sqrt(n) || 1);
    }
  }

  /** Words that mean nearly the same as this one, with how strongly (0 to 1). */
  private similarTo(stemmed: string): Map<string, number> {
    const out = new Map<string, number>([[stemmed, 1]]);
    const g = this.groupOf.get(stemmed);
    if (g !== undefined) for (const w of this.groupMembers[g]!) if (w !== stemmed) out.set(w, 0.75);
    const mine = this.ctx.get(stemmed);
    if ((this.ctxCount.get(stemmed) ?? 0) >= LEARN_MIN && mine) {
      const found: [string, number][] = [];
      const myNorm = this.ctxNorm.get(stemmed)!;
      for (const [t, c] of this.ctx) {
        if (t === stemmed || (this.ctxCount.get(t) ?? 0) < LEARN_MIN) continue;
        let dot = 0;
        for (let i = 0; i < DIM; i++) dot += mine[i]! * c[i]!;
        const cos = dot / (myNorm * this.ctxNorm.get(t)!);
        if (cos >= LEARN_COSINE) found.push([t, cos * 0.7]);
      }
      found.sort((a, b) => b[1] - a[1]);
      for (const [t, w] of found.slice(0, 12)) if (!out.has(t)) out.set(t, w);
    }
    return out;
  }

  private semantic(query: string, inScope: (d: Doc) => boolean): Scored[] {
    const qStems = [...new Set(tokenize(query).filter((t) => !STOP.has(t)).map(stem))].slice(0, 8);
    if (qStems.length === 0) return [];
    const similar = qStems.map((q) => this.similarTo(q));
    const N = Math.max(1, [...this.docs.values()].filter((d) => d.stf).length);
    const out: Scored[] = [];

    for (const d of this.docs.values()) {
      if (!inScope(d)) continue;
      const nameStems = d.nameWords.map(stem);
      let score = 0;
      let matched = 0;
      let usedSimilar = false;
      const needles: string[] = [];
      for (const sims of similar) {
        let best = 0;
        let bestIsSimilar = false;
        for (const [w, weight] of sims) {
          let s = 0;
          if (nameStems.includes(w)) s = 4 * weight;
          const tf = d.stf?.get(w);
          if (tf) {
            const df = this.stemInv.get(w)?.size ?? 1;
            const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
            s = Math.max(s, weight * idf * ((tf * 2.2) / (tf + 1.2 * (0.25 + 0.75 * (d.len / this.avgLen)))));
            needles.push(w);
          }
          if (s > best) {
            best = s;
            bestIsSimilar = weight < 1;
          }
        }
        if (best > 0) {
          matched++;
          score += best;
          if (bestIsSimilar) usedSimilar = true;
        }
      }
      // Longer questions need most of their ideas present, so one stray word does not count as a match.
      if (matched === 0 || matched < Math.ceil(qStems.length / 2)) continue;
      const snippet = d.text ? this.snippetFor(d, needles) : undefined;
      const strength: Strength = usedSimilar || matched < qStems.length ? 'possible' : 'good';
      out.push({ doc: d, score: score * (matched / qStems.length), via: usedSimilar ? 'meaning' : 'words', strength, snippet });
    }
    return out.sort((a, b) => b.score - a.score).slice(0, 40);
  }

  // ---- words engine ----

  private expand(term: string): { word: string; weight: number }[] {
    const list = [{ word: term, weight: 1 }];
    if (term.length >= 3) {
      let n = 0;
      for (const w of this.inverted.keys()) {
        if (w === term) continue;
        if (w.startsWith(term)) list.push({ word: w, weight: 0.6 });
        else if (term.length >= 5 && within1(term, w)) list.push({ word: w, weight: 0.4 });
        else continue;
        if (++n >= 40) break;
      }
    }
    return list;
  }

  private lexical(query: string, inScope: (d: Doc) => boolean): Scored[] {
    const phrases: string[] = [];
    const rest = query.replace(/"([^"]+)"/g, (_m, p: string) => {
      const n = normalise(p).trim();
      if (n) phrases.push(n);
      return ' ';
    });
    let terms = tokenize(rest);
    const meaningful = terms.filter((t) => !STOP.has(t));
    if (meaningful.length) terms = meaningful;
    terms = [...new Set(terms)].slice(0, 8);
    if (terms.length === 0 && phrases.length === 0) return [];
    const whole = normalise(query.replace(/"/g, '')).trim();

    const expansions = terms.map((t) => this.expand(t));
    const out: Scored[] = [];
    const N = Math.max(1, [...this.docs.values()].filter((d) => d.tf).length);

    for (const d of this.docs.values()) {
      if (!inScope(d)) continue;
      let score = 0;
      let nameHit = false;
      let textHit = false;
      let ok = true;
      let allExact = true;
      const matchedWords: string[] = [];

      for (let ti = 0; ti < terms.length; ti++) {
        const term = terms[ti]!;
        let nameScore = 0;
        if (d.nameWords.includes(term)) nameScore = 5;
        else if (d.nameWords.some((w) => w.startsWith(term))) nameScore = 3;
        else if (d.nameLower.includes(term)) nameScore = 2.5;
        else if (term.length >= 5 && d.nameWords.some((w) => within1(term, w))) nameScore = 1.5;
        if (nameScore !== 5 && !d.tf?.get(term)) allExact = false;

        let contentScore = 0;
        if (d.tf) {
          for (const { word, weight } of expansions[ti]!) {
            const tf = d.tf.get(word);
            if (!tf) continue;
            const df = this.inverted.get(word)?.size ?? 1;
            const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
            const norm = tf * 2.2 / (tf + 1.2 * (0.25 + 0.75 * (d.len / this.avgLen)));
            contentScore += weight * idf * norm;
            matchedWords.push(word);
          }
        }
        if (nameScore === 0 && contentScore === 0) {
          ok = false;
          break;
        }
        if (nameScore > 0) nameHit = true;
        if (contentScore > 0) textHit = true;
        score += nameScore + contentScore;
      }
      if (!ok) continue;

      for (const p of phrases) {
        const inName = d.nameLower.includes(p);
        const inText = d.textLower?.includes(p) ?? false;
        if (!inName && !inText) {
          ok = false;
          break;
        }
        if (inName) nameHit = true;
        if (inText) textHit = true;
        score += 4;
        matchedWords.push(p);
      }
      if (!ok) continue;
      const wholeInName = !!whole && d.nameLower.includes(whole);
      if (wholeInName) score += 4;

      let snippet: Snippet[] | undefined;
      if (textHit && d.text && d.textLower) snippet = this.snippetFor(d, [...phrases, ...matchedWords]);
      out.push({ doc: d, score, via: nameHit ? 'name' : 'words', strength: wholeInName || allExact ? 'strong' : 'good', snippet });
    }
    return out.sort((a, b) => b.score - a.score).slice(0, 60);
  }

  private snippetFor(d: Doc, needles: string[]): Snippet[] | undefined {
    const text = d.text!;
    // Lowercasing can change lengths for a few scripts; fall back to a plain start when offsets drift.
    if (d.textLower!.length !== text.length) return [{ t: text.slice(0, 160).replace(/\s+/g, ' '), m: false }];
    const lower = d.textLower!;
    let at = -1;
    for (const n of needles) {
      const i = lower.indexOf(n);
      if (i >= 0 && (at < 0 || i < at)) at = i;
    }
    if (at < 0) return undefined;
    const start = Math.max(0, at - 70);
    const end = Math.min(text.length, at + 110);
    const slice = text.slice(start, end).replace(/\s+/g, ' ');
    const re = new RegExp(needles.filter(Boolean).map(escapeRe).sort((a, b) => b.length - a.length).join('|'), 'gi');
    const segs: Snippet[] = [];
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(slice))) {
      if (m[0] === '') {
        re.lastIndex++;
        continue;
      }
      if (m.index > last) segs.push({ t: slice.slice(last, m.index), m: false });
      segs.push({ t: m[0], m: true });
      last = m.index + m[0].length;
    }
    if (last < slice.length) segs.push({ t: slice.slice(last), m: false });
    if (start > 0) segs.unshift({ t: '…', m: false });
    if (end < text.length) segs.push({ t: '…', m: false });
    return segs;
  }

  async search(
    query: string,
    opts: { mode?: SearchMode; type?: string; scope?: string; limit?: number } = {},
  ): Promise<{ hits: Hit[]; mode: SearchMode; meaningUsed: boolean }> {
    await this.refresh();
    const q = query.trim().slice(0, 200);
    const mode = opts.mode === 'exact' ? 'exact' : 'smart';
    const limit = Math.min(Math.max(opts.limit ?? 40, 1), 100);
    const scope = opts.scope ? opts.scope.replace(/^\/+|\/+$/g, '') : '';
    const type = opts.type && opts.type !== 'all' ? opts.type : '';
    const typeOk = (d: Doc) => !type || type === 'folder' || d.kind === type;
    const inScope = (d: Doc) => (!scope || d.path.startsWith(`${scope}/`)) && typeOk(d);
    if (!q) return { hits: [], mode, meaningUsed: false };

    const lex = type === 'folder' ? [] : this.lexical(q, inScope);
    let meaning: Scored[] = [];
    let meaningUsed = false;
    if (mode === 'smart' && type !== 'folder') {
      try {
        meaning = this.semantic(q, inScope);
        meaningUsed = true;
      } catch {
        meaning = [];
      }
    }

    const ranked = new Map<string, { s: Scored; rrf: number }>();
    const add = (list: Scored[], weight: number) => {
      list.forEach((s, i) => {
        const cur = ranked.get(s.doc.path);
        const rrf = weight / (60 + i);
        if (cur) {
          cur.rrf += rrf;
          if (!cur.s.snippet && s.snippet) cur.s.snippet = s.snippet;
          // The best reason anything found it is how strong the match is.
          if (RANK[s.strength] > RANK[cur.s.strength]) cur.s.strength = s.strength;
        } else ranked.set(s.doc.path, { s: { ...s }, rrf });
      });
    };
    add(lex, 1);
    if (mode === 'smart') add(meaning, 0.8);

    let hits: Hit[] = [...ranked.values()]
      .sort((a, b) => RANK[b.s.strength] - RANK[a.s.strength] || b.rrf - a.rrf)
      .slice(0, limit)
      .map(({ s, rrf }) => ({
        path: s.doc.path,
        dir: s.doc.dir,
        name: s.doc.name,
        type: 'file' as const,
        kind: s.doc.kind,
        size: s.doc.size,
        mtime: s.doc.mtime,
        score: Math.round(rrf * 10000) / 10000,
        via: s.via,
        strength: s.strength,
        snippet: s.snippet,
      }));

    // Folders match by name only.
    if (!type || type === 'folder') {
      const terms = tokenize(q).filter((t) => !STOP.has(t));
      const whole = normalise(q.replace(/"/g, '')).trim();
      if (terms.length) {
        const found: Hit[] = [];
        for (const f of this.folders) {
          if (scope && !f.startsWith(`${scope}/`)) continue;
          const name = f.split('/').at(-1)!;
          const lower = normalise(name);
          if (terms.every((t) => lower.includes(t))) {
            const words = tokenize(name);
            found.push({
              path: f,
              dir: f.split('/').slice(0, -1).join('/'),
              name,
              type: 'dir',
              kind: 'folder',
              size: 0,
              mtime: 0,
              score: 1,
              via: 'name',
              strength: lower.includes(whole) || terms.every((t) => words.includes(t)) ? 'strong' : 'good',
            });
          }
        }
        // Folders lead within their strength group; the sort keeps that order.
        hits = [...found.slice(0, 8), ...hits].sort((a, b) => RANK[b.strength] - RANK[a.strength]);
      }
    }
    return { hits: hits.slice(0, limit), mode, meaningUsed };
  }
}
