export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function api<T = unknown>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    credentials: 'same-origin',
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new ApiError(res.status, data.error ?? 'Something went wrong');
  return data as T;
}

export interface Entry {
  name: string;
  type: 'dir' | 'file';
  size: number;
  mtime: number;
}

export interface Listing {
  path: string;
  entries: Entry[];
  freeBytes: number;
  allowed: string[];
}

export interface ShareLink {
  id: string;
  path: string;
  label: string;
  kind: 'file' | 'folder' | 'missing';
  createdAt: number;
  expiresAt: number | null;
  expired: boolean;
  url: string;
}

export interface PassLink {
  id: string;
  path: string;
  label: string;
  createdAt: number;
  expiresAt: number;
  expired: boolean;
  url: string;
}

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
