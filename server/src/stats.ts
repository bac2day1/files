import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { baseOf, isInside, parentOf, rebase } from './tree.js';

/** Detailed visits are kept this long; older ones only survive as lifetime totals. */
export const KEEP_DAYS = 90;
const HOUR = 3600_000;
const DAY = 24 * HOUR;
/** A visitor coming back after this long counts as a new visit. */
const VISIT_GAP = 30 * 60_000;
/** "Here now" means seen within this long. */
const HERE_FOR = 5 * 60_000;
/** A video still being watched is written down once its page has been quiet this long. */
const WATCH_IDLE = 10 * 60_000;
const MAX_EVENTS = 500_000;
const MAX_WATCHING = 5000;

export type StatKind = 'view' | 'dl' | 'play' | 'watch' | 'up';

/** One thing a visitor did through a link. Short keys keep the log small. */
export interface StatEvent {
  t: number;
  k: StatKind;
  /** The share or file-request link it came through. */
  l: string;
  /** The file or folder it touched (inside this person's drive), or null for pages that are not an item (an upload page, a picked-items page). */
  p: string | null;
  /** Anonymous visitor id (a hash of the random cookie). */
  v: string;
  /** 1 when the page was a folder listing. */
  f?: 1;
  /** Device: phone, tablet or desktop. */
  d?: 'p' | 't' | 'd';
  b?: string;
  /** Where the visitor came from: "qr", or another website's hostname. Missing means typed, pasted or sent in a message. */
  s?: string;
  /** Country code, or "LAN" for the local network. */
  c?: string;
  /** Seconds of video watched, and the video's length. */
  w?: number;
  n?: number;
}

export type Visitor = Pick<StatEvent, 'v' | 'd' | 'b' | 's' | 'c'>;

interface Tally {
  v: number;
  d: number;
  p: number;
  u: number;
  /** First time anything was counted. */
  f: number;
}

export type RangeKey = '24h' | '7d' | '30d' | '90d';
export const RANGES: RangeKey[] = ['24h', '7d', '30d', '90d'];

export interface Scope {
  path?: string;
  dir?: boolean;
  link?: string;
}

export interface Totals {
  visitors: number;
  visits: number;
  views: number;
  downloads: number;
  plays: number;
  uploads: number;
  /** Average share of each video that was watched (0 to 1), or null when nothing was played. */
  watched: number | null;
}

type Row = { key: string; count: number };

export interface StatsReport {
  range: RangeKey;
  start: number;
  end: number;
  step: number;
  totals: Totals;
  previous: Totals | null;
  series: ({ t: number } & Omit<Totals, 'watched'>)[];
  here: number;
  lifetime: { views: number; downloads: number; plays: number; uploads: number; since: number | null };
  links?: { id: string; name: string; kind: string; views: number; uploads: number; visitors: number }[];
  items?: { path: string; name: string; dir: boolean; views: number; downloads: number; plays: number; visitors: number }[];
  devices: Row[];
  browsers: Row[];
  sources: Row[];
  countries: Row[];
}

export interface LinkSummary {
  views: number;
  visitors: number;
  uploads: number;
  /** Views and downloads in each of the last 14 days, oldest first. */
  spark: number[];
}

// ---- Recognising visits ----

const BOTS = /bot|crawl|spider|slurp|facebookexternalhit|embedly|preview|whatsapp|telegram|discord|slack|skype|curl|wget|python|java\/|httpclient|okhttp|headless|lighthouse|monitor/i;
export const isBot = (ua: string) => !ua || BOTS.test(ua);

export function deviceOf(ua: string): 'p' | 't' | 'd' {
  if (/iPad|Tablet|Android(?!.*Mobile)/i.test(ua)) return 't';
  if (/Mobi|iPhone|iPod|Android/i.test(ua)) return 'p';
  return 'd';
}

export function browserOf(ua: string): string {
  if (/Edg(e|A|iOS)?\//.test(ua)) return 'Edge';
  if (/OPR\/|Opera/.test(ua)) return 'Opera';
  if (/SamsungBrowser/.test(ua)) return 'Samsung Internet';
  if (/Firefox\/|FxiOS/.test(ua)) return 'Firefox';
  if (/CriOS|Chrome\//.test(ua)) return 'Chrome';
  if (/Safari\//.test(ua)) return 'Safari';
  return 'Other';
}

/** Only a person opening the page counts: not images or video bytes the page pulls in, link previews or prefetches. */
export function isNavigation(req: FastifyRequest, download: boolean): boolean {
  if (req.method !== 'GET') return false;
  if (req.headers['sec-purpose'] || req.headers.purpose) return false;
  const range = req.headers.range;
  if (typeof range === 'string' && !/^bytes=0-/.test(range)) return false;
  const dest = req.headers['sec-fetch-dest'];
  if (typeof dest === 'string') return dest === 'document' || dest === 'iframe' || (download && dest === 'empty');
  return download || String(req.headers.accept ?? '').includes('text/html');
}

const PRIVATE = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|::1$|f[cd][0-9a-f]{2}:|fe80:)/i;
export const isPrivateIp = (ip: string) => PRIVATE.test(ip.replace(/^::ffff:/, ''));

const COOKIE = /(?:^|;\s*)fv=([A-Za-z0-9_-]{22})(?:;|$)/;

/**
 * Who is this, anonymously? A random id in a cookie that only the share site can see (never the admin site),
 * so the same person is counted once across visits. Only a hash of it is stored.
 */
export function visitorFrom(req: FastifyRequest, reply: FastifyReply, opts: { secure: boolean; host: string; country?: string }): Visitor {
  let raw = COOKIE.exec(String(req.headers.cookie ?? ''))?.[1];
  if (!raw) {
    raw = crypto.randomBytes(16).toString('base64url');
    reply.header('Set-Cookie', `fv=${raw}; Path=/; Max-Age=34560000; HttpOnly; SameSite=Lax${opts.secure ? '; Secure' : ''}`);
  }
  const ua = String(req.headers['user-agent'] ?? '');
  const query = (req.query ?? {}) as Record<string, unknown>;
  let s: string | undefined;
  if ('qr' in query) s = 'qr';
  else if (typeof req.headers.referer === 'string') {
    try {
      const from = new URL(req.headers.referer);
      if (from.host.toLowerCase() !== opts.host) s = from.hostname.toLowerCase().replace(/^www\./, '').slice(0, 80);
    } catch {
      // Not a real address; treat it as a direct visit.
    }
  }
  return {
    v: crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16),
    d: deviceOf(ua),
    b: browserOf(ua),
    ...(s ? { s } : {}),
    ...(opts.country ? { c: opts.country } : {}),
  };
}

// ---- Adding things up ----

const blank = (): Omit<Totals, 'watched'> => ({ visitors: 0, visits: 0, views: 0, downloads: 0, plays: 0, uploads: 0 });

function bump(t: { views: number; downloads: number; plays: number; uploads: number }, k: StatKind) {
  if (k === 'view') t.views++;
  else if (k === 'dl') t.downloads++;
  else if (k === 'play') t.plays++;
  else if (k === 'up') t.uploads++;
}

function totalsOf(list: StatEvent[]): Totals {
  const out = { ...blank(), watched: null as number | null };
  const people = new Set<string>();
  const last = new Map<string, number>();
  let sum = 0;
  let count = 0;
  for (const e of list) {
    people.add(e.v);
    const prev = last.get(e.v);
    if (prev === undefined || e.t - prev > VISIT_GAP) out.visits++;
    last.set(e.v, e.t);
    bump(out, e.k);
    if (e.k === 'watch' && e.n) {
      sum += Math.min(1, (e.w ?? 0) / e.n);
      count++;
    }
  }
  out.visitors = people.size;
  out.watched = count ? sum / count : null;
  return out;
}

const ranked = (m: Map<string, number>): Row[] => [...m].map(([key, count]) => ({ key, count })).sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));

function frame(range: RangeKey, tzMinutes: number, now: number) {
  const off = tzMinutes * 60_000;
  if (range === '24h') return { step: HOUR, count: 24, end: Math.floor((now - off) / HOUR) * HOUR + off + HOUR };
  const end = Math.floor((now - off) / DAY) * DAY + off + DAY;
  if (range === '7d') return { step: 6 * HOUR, count: 28, end };
  return { step: DAY, count: range === '30d' ? 30 : 90, end };
}

/** Each person's link visits, kept next to their own data. */
export class StatsStore {
  private events: StatEvent[] = [];
  private archive: Record<string, Tally> = {};
  private pending: StatEvent[] = [];
  private timer: NodeJS.Timeout | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private here = new Map<string, { t: number; v: string; l: string; p: string | null }>();
  private watching = new Map<string, { ev: StatEvent; at: number }>();
  private opensCache: Map<string, number> | null = null;
  private readonly logFile: string;
  private readonly sumFile: string;

  constructor(dir: string) {
    this.logFile = path.join(dir, 'stats.jsonl');
    this.sumFile = path.join(dir, 'stats.json');
    try {
      this.archive = (JSON.parse(fs.readFileSync(this.sumFile, 'utf8')) as { archive?: Record<string, Tally> }).archive ?? {};
    } catch {
      // Nothing counted yet.
    }
    try {
      for (const line of fs.readFileSync(this.logFile, 'utf8').split('\n')) {
        if (!line) continue;
        try {
          const e = JSON.parse(line) as StatEvent;
          if (typeof e.t === 'number' && typeof e.k === 'string' && typeof e.l === 'string' && typeof e.v === 'string') this.events.push(e);
        } catch {
          // A half-written last line after a crash is skipped.
        }
      }
    } catch {
      // Nothing counted yet.
    }
    this.events.sort((a, b) => a.t - b.t);
    this.prune();
  }

  record(e: StatEvent) {
    let i = this.events.length;
    while (i > 0 && this.events[i - 1]!.t > e.t) i--;
    this.events.splice(i, 0, e);
    this.pending.push(e);
    this.opensCache = null;
    this.here.set(`${e.l}|${e.v}`, { t: Date.now(), v: e.v, l: e.l, p: e.p });
    if (this.events.length > MAX_EVENTS) this.prune(Date.now(), this.events.length - MAX_EVENTS);
    if (!this.timer) {
      this.timer = setTimeout(() => void this.flush(), 1500);
      this.timer.unref();
    }
  }

  /** Video pages report a play, then how much has been watched every so often while the page is open. */
  beacon(kind: 'play' | 'beat' | 'watch', page: string, base: Omit<StatEvent, 't' | 'k'>, watched: number, length: number, now = Date.now()) {
    this.sweep(now);
    this.here.set(`${base.l}|${base.v}`, { t: now, v: base.v, l: base.l, p: base.p });
    let open = this.watching.get(page);
    if (kind === 'play' && !open) {
      this.record({ ...base, t: now, k: 'play' });
      open = { ev: { ...base, t: now, k: 'watch', w: 0, n: 0 }, at: now };
      this.watching.set(page, open);
      if (this.watching.size > MAX_WATCHING) this.commit(this.watching.keys().next().value!);
    }
    if (!open) return;
    open.at = now;
    open.ev.w = Math.max(open.ev.w ?? 0, Math.min(Math.round(watched), 86_400));
    open.ev.n = Math.max(open.ev.n ?? 0, Math.min(Math.round(length), 86_400));
  }

  private commit(page: string) {
    const open = this.watching.get(page);
    this.watching.delete(page);
    if (open) this.record(open.ev);
  }

  private sweep(now: number) {
    for (const [page, open] of this.watching) if (now - open.at > WATCH_IDLE) this.commit(page);
    for (const [key, h] of this.here) if (now - h.t > HERE_FOR * 2) this.here.delete(key);
  }

  flush(): Promise<unknown> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.pending.length) {
      const lines = this.pending.map((e) => JSON.stringify(e)).join('\n') + '\n';
      this.pending = [];
      this.chain = this.chain.then(() => fs.promises.appendFile(this.logFile, lines)).catch(() => undefined);
    }
    return this.chain;
  }

  async close() {
    for (const page of [...this.watching.keys()]) this.commit(page);
    await this.flush();
  }

  /** Moves visits older than the keep period into lifetime totals. */
  prune(now = Date.now(), extra = 0) {
    const cutoff = now - KEEP_DAYS * DAY;
    let n = 0;
    while (n < this.events.length && (this.events[n]!.t < cutoff || n < extra)) n++;
    if (n === 0) return;
    for (const e of this.events.slice(0, n)) {
      for (const key of [`l:${e.l}`, ...(e.p === null ? [] : [`p:${e.p}`])]) {
        const t = (this.archive[key] ??= { v: 0, d: 0, p: 0, u: 0, f: e.t });
        if (e.k === 'view') t.v++;
        else if (e.k === 'dl') t.d++;
        else if (e.k === 'play') t.p++;
        else if (e.k === 'up') t.u++;
        t.f = Math.min(t.f, e.t);
      }
    }
    this.events = this.events.slice(n);
    this.opensCache = null;
    this.rewrite();
  }

  private rewrite() {
    const snapshot = this.events.slice();
    const summary = JSON.stringify({ archive: this.archive });
    this.pending = [];
    this.chain = this.chain
      .then(async () => {
        await fs.promises.writeFile(`${this.logFile}.tmp`, snapshot.map((e) => JSON.stringify(e)).join('\n') + (snapshot.length ? '\n' : ''));
        await fs.promises.rename(`${this.logFile}.tmp`, this.logFile);
        await fs.promises.writeFile(`${this.sumFile}.tmp`, summary);
        await fs.promises.rename(`${this.sumFile}.tmp`, this.sumFile);
      })
      .catch(() => undefined);
  }

  /** Stats stay with a file or folder when it is renamed or moved. */
  followMove(from: string, to: string) {
    let hit = false;
    const move = (x: { p: string | null }) => {
      if (x.p !== null && isInside(x.p, from)) {
        x.p = rebase(x.p, from, to);
        hit = true;
      }
    };
    this.events.forEach(move);
    for (const open of this.watching.values()) move(open.ev);
    this.here.forEach(move);
    for (const key of Object.keys(this.archive)) {
      if (!key.startsWith('p:') || !isInside(key.slice(2), from)) continue;
      const to2 = `p:${rebase(key.slice(2), from, to)}`;
      const a = this.archive[key]!;
      const b = this.archive[to2];
      this.archive[to2] = b ? { v: a.v + b.v, d: a.d + b.d, p: a.p + b.p, u: a.u + b.u, f: Math.min(a.f, b.f) } : a;
      delete this.archive[key];
      hit = true;
    }
    if (hit) {
      this.opensCache = null;
      this.rewrite();
    }
  }

  private matcher(scope: Scope) {
    return (e: { l: string; p: string | null }) =>
      scope.link !== undefined
        ? e.l === scope.link
        : scope.path !== undefined
          ? e.p !== null && (scope.dir ? isInside(e.p, scope.path) || scope.path === '' : e.p === scope.path)
          : true;
  }

  /** Views and downloads per item, with folders adding up everything inside them. Used for the counts in file lists. */
  opens(): Map<string, number> {
    if (this.opensCache) return this.opensCache;
    const out = new Map<string, number>();
    const add = (p: string, n: number) => {
      for (let cur = p; ; cur = parentOf(cur)) {
        out.set(cur, (out.get(cur) ?? 0) + n);
        if (cur === '') break;
      }
    };
    for (const e of this.events) if (e.p !== null && (e.k === 'view' || e.k === 'dl')) add(e.p, 1);
    for (const [key, t] of Object.entries(this.archive)) if (key.startsWith('p:')) add(key.slice(2), t.v + t.d);
    this.opensCache = out;
    return out;
  }

  /** Small per-link numbers for the Shared links list. */
  summaries(now = Date.now()): Map<string, LinkSummary> {
    const out = new Map<string, LinkSummary & { people: Set<string> }>();
    const first = now - 14 * DAY;
    for (const e of this.events) {
      let s = out.get(e.l);
      if (!s) out.set(e.l, (s = { views: 0, visitors: 0, uploads: 0, spark: new Array<number>(14).fill(0), people: new Set() }));
      s.people.add(e.v);
      if (e.k === 'up') s.uploads++;
      if (e.k !== 'view' && e.k !== 'dl') continue;
      s.views++;
      if (e.t >= first) s.spark[Math.min(13, Math.floor((e.t - first) / DAY))]!++;
    }
    for (const [key, t] of Object.entries(this.archive)) {
      if (!key.startsWith('l:')) continue;
      const s = out.get(key.slice(2));
      if (s) {
        s.views += t.v + t.d;
        s.uploads += t.u;
      } else out.set(key.slice(2), { views: t.v + t.d, visitors: 0, uploads: t.u, spark: new Array<number>(14).fill(0), people: new Set() });
    }
    return new Map([...out].map(([id, { people, ...s }]) => [id, { ...s, visitors: people.size }]));
  }

  report(scope: Scope, range: RangeKey, tzMinutes: number, nameOf: (linkId: string) => { name: string; kind: string } | undefined, now = Date.now()): StatsReport {
    const match = this.matcher(scope);
    const all = [...this.events, ...[...this.watching.values()].map((o) => o.ev)].filter(match).sort((a, b) => a.t - b.t);
    const { step, count, end } = frame(range, tzMinutes, now);
    const start = end - step * count;
    const span = end - start;
    const list = all.filter((e) => e.t >= start && e.t < end);
    const before = all.filter((e) => e.t >= start - span && e.t < start);
    const kept = now - KEEP_DAYS * DAY;

    const series = Array.from({ length: count }, (_, i) => ({ t: start + i * step, ...blank() }));
    const people = series.map(() => new Set<string>());
    const last = new Map<string, number>();
    const visitStarts: StatEvent[] = [];
    const lastDevice = new Map<string, string>();
    const lastBrowser = new Map<string, string>();
    const lastCountry = new Map<string, string>();
    const links = new Map<string, { views: number; uploads: number; people: Set<string> }>();
    const items = new Map<string, { views: number; downloads: number; plays: number; uploads: number; dir: boolean; people: Set<string> }>();
    for (const e of list) {
      const i = Math.min(count - 1, Math.floor((e.t - start) / step));
      const b = series[i]!;
      people[i]!.add(e.v);
      const prev = last.get(e.v);
      if (prev === undefined || e.t - prev > VISIT_GAP) {
        b.visits++;
        visitStarts.push(e);
      }
      last.set(e.v, e.t);
      bump(b, e.k);
      if (e.d) lastDevice.set(e.v, e.d);
      if (e.b) lastBrowser.set(e.v, e.b);
      lastCountry.set(e.v, e.c ?? '??');
      if (scope.link === undefined) {
        const l = links.get(e.l) ?? { views: 0, uploads: 0, people: new Set<string>() };
        if (e.k === 'view' || e.k === 'dl') l.views++;
        if (e.k === 'up') l.uploads++;
        l.people.add(e.v);
        links.set(e.l, l);
      }
      if (e.p !== null) {
        const it = items.get(e.p) ?? { views: 0, downloads: 0, plays: 0, uploads: 0, dir: false, people: new Set<string>() };
        bump(it, e.k);
        if (e.f) it.dir = true;
        it.people.add(e.v);
        items.set(e.p, it);
      }
    }
    series.forEach((b, i) => (b.visitors = people[i]!.size));

    const tally = (m: Map<string, string>) => {
      const out = new Map<string, number>();
      for (const v of m.values()) out.set(v, (out.get(v) ?? 0) + 1);
      return ranked(out);
    };
    const sources = new Map<string, number>();
    for (const e of visitStarts) sources.set(e.s ?? 'direct', (sources.get(e.s ?? 'direct') ?? 0) + 1);

    let here = 0;
    const seen = new Set<string>();
    for (const h of this.here.values()) {
      if (now - h.t <= HERE_FOR && match(h) && !seen.has(h.v)) {
        seen.add(h.v);
        here++;
      }
    }

    const life = { views: 0, downloads: 0, plays: 0, uploads: 0, since: null as number | null };
    const firstAt = (t: number) => (life.since = life.since === null ? t : Math.min(life.since, t));
    for (const e of all) {
      bump(life, e.k);
      firstAt(e.t);
    }
    for (const [key, t] of Object.entries(this.archive)) {
      const counted =
        scope.link !== undefined ? key === `l:${scope.link}` : scope.path !== undefined ? key.startsWith('p:') && match({ l: '', p: key.slice(2) }) : key.startsWith('l:');
      if (!counted) continue;
      life.views += t.v;
      life.downloads += t.d;
      life.plays += t.p;
      life.uploads += t.u;
      firstAt(t.f);
    }

    const showItems = scope.link !== undefined || scope.dir || scope.path === undefined;
    return {
      range,
      start,
      end,
      step,
      totals: totalsOf(list),
      previous: start - span >= kept ? totalsOf(before) : null,
      series,
      here,
      lifetime: life,
      ...(scope.link === undefined
        ? {
            links: [...links]
              .map(([id, l]) => ({ id, ...(nameOf(id) ?? { name: 'Removed link', kind: 'removed' }), views: l.views, uploads: l.uploads, visitors: l.people.size }))
              .sort((a, b) => b.views + b.uploads - (a.views + a.uploads) || b.visitors - a.visitors)
              .slice(0, 12),
          }
        : {}),
      ...(showItems
        ? {
            items: [...items]
              .map(([p, it]) => ({ path: p, name: p === '' ? 'Home' : baseOf(p), dir: it.dir, views: it.views, downloads: it.downloads, plays: it.plays, visitors: it.people.size }))
              .sort((a, b) => b.views + b.downloads - (a.views + a.downloads) || b.visitors - a.visitors)
              .slice(0, 12),
          }
        : {}),
      devices: tally(lastDevice),
      browsers: tally(lastBrowser),
      sources: ranked(sources),
      countries: tally(lastCountry),
    };
  }
}
