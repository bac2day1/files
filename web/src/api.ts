export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

function fallbackError(status: number) {
  if (status === 504 || status === 524) return 'The server took too long to respond';
  if (status === 502 || status === 503 || status === 521 || status === 522) return 'The server is temporarily unavailable';
  return 'Something went wrong';
}

export async function api<T = unknown>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    credentials: 'same-origin',
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new ApiError(res.status, data.error ?? fallbackError(res.status));
  return data as T;
}

export interface Entry {
  name: string;
  type: 'dir' | 'file';
  size: number;
  mtime: number;
  favorite?: boolean;
  /** Number of the current version, present only when earlier copies are kept. */
  versions?: number;
  /** Times this was opened or downloaded through share links (folders add up what is inside them). */
  opens?: number;
}

export interface FavoriteEntry {
  path: string;
  dir: string;
  name: string;
  type: 'dir' | 'file';
  size: number;
  mtime: number;
}

export interface Listing {
  path: string;
  entries: Entry[];
  favorites: FavoriteEntry[];
  freeBytes: number;
  allowed: string[];
}

export interface ShareLink {
  id: string;
  path: string;
  label: string;
  kind: 'file' | 'folder' | 'selection' | 'missing';
  names?: string[];
  createdAt: number;
  expiresAt: number | null;
  expired: boolean;
  url: string;
  stats: LinkStats;
}

export interface PassLink {
  id: string;
  path: string;
  label: string;
  message: string;
  allowedTypes: string[] | null;
  approval: boolean;
  createdAt: number;
  expiresAt: number;
  expired: boolean;
  url: string;
  stats: LinkStats;
}

export interface LinkStats {
  views: number;
  visitors: number;
  uploads: number;
  /** Views and downloads in each of the last 14 days, oldest first. */
  spark: number[];
}

export interface StatsTotals {
  visitors: number;
  visits: number;
  views: number;
  downloads: number;
  plays: number;
  uploads: number;
  watched: number | null;
}

export interface StatsRow {
  key: string;
  count: number;
}

export interface StatsReport {
  range: '24h' | '7d' | '30d' | '90d';
  start: number;
  end: number;
  step: number;
  totals: StatsTotals;
  previous: StatsTotals | null;
  series: ({ t: number } & Omit<StatsTotals, 'watched'>)[];
  here: number;
  lifetime: { views: number; downloads: number; plays: number; uploads: number; since: number | null };
  links?: { id: string; name: string; kind: 'share' | 'selection' | 'request' | 'removed'; views: number; uploads: number; visitors: number }[];
  items?: { path: string; name: string; dir: boolean; views: number; downloads: number; plays: number; visitors: number }[];
  devices: StatsRow[];
  browsers: StatsRow[];
  sources: StatsRow[];
  countries: StatsRow[];
  /** Whether the country lookup file is in place. */
  geo: boolean;
}

export interface Peek {
  kind: 'text' | 'image' | 'video' | 'pdf' | 'other' | 'folder';
  size: number;
  mtime: number;
  text?: string;
  truncated?: boolean;
  animated?: boolean;
  converted?: boolean;
  folders?: number;
  files?: number;
  names?: { name: string; isDir: boolean }[];
}

export interface SearchHit {
  path: string;
  dir: string;
  name: string;
  type: 'file' | 'dir';
  kind: string;
  size: number;
  mtime: number;
  via: 'name' | 'words' | 'meaning';
  /** How well it matches: the whole search in the name or every word as written, every word found loosely, or only similar meaning / part of the question. */
  strength: 'strong' | 'good' | 'possible';
  snippet?: { t: string; m: boolean }[];
  favorite?: boolean;
}

export interface TrashEntry {
  id: string;
  path: string;
  name: string;
  type: 'file' | 'dir';
  size: number;
  deletedAt: number;
  purgeAt: number | null;
  versions: number;
}

export interface IncomingFile {
  id: string;
  passId: string;
  name: string;
  size: number;
  at: number;
  folder: string;
  label: string;
  canApprove: boolean;
}

export const join = (a: string, b: string) => (a ? `${a}/${b}` : b);
export const parentOf = (p: string) => p.split('/').slice(0, -1).join('/');
export const baseOf = (p: string) => p.split('/').pop() ?? p;

export const DRAG_TYPE = 'application/x-tag-paths';

export function formatSize(n: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${i === 0 ? n : n.toFixed(1)} ${units[i]}`;
}

export function formatWhen(ts: number): string {
  return new Date(ts).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export function formatAgo(ts: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} hr ago`;
  if (s < 7 * 86400) return `${Math.round(s / 86400)} d ago`;
  return new Date(ts).toLocaleDateString(undefined, { dateStyle: 'medium' });
}
