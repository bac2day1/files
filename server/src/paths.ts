import fs from 'node:fs';
import path from 'node:path';

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

interface TypeInfo {
  mime: string;
  /** Types visitors with an upload pass may add. Anything that can run script is admin-only. */
  pass: boolean;
}

const TYPES: Record<string, TypeInfo> = {
  txt: { mime: 'text/plain; charset=utf-8', pass: true },
  md: { mime: 'text/plain; charset=utf-8', pass: true },
  csv: { mime: 'text/plain; charset=utf-8', pass: true },
  json: { mime: 'text/plain; charset=utf-8', pass: true },
  log: { mime: 'text/plain; charset=utf-8', pass: true },
  // Served as plain text, so nothing inside an XML file can ever run.
  xml: { mime: 'text/plain; charset=utf-8', pass: true },
  png: { mime: 'image/png', pass: true },
  jpg: { mime: 'image/jpeg', pass: true },
  jpeg: { mime: 'image/jpeg', pass: true },
  gif: { mime: 'image/gif', pass: true },
  webp: { mime: 'image/webp', pass: true },
  avif: { mime: 'image/avif', pass: true },
  heic: { mime: 'image/heic', pass: true },
  heif: { mime: 'image/heif', pass: true },
  pdn: { mime: 'application/octet-stream', pass: true },
  mp4: { mime: 'video/mp4', pass: true },
  webm: { mime: 'video/webm', pass: true },
  pdf: { mime: 'application/pdf', pass: true },
  docx: { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', pass: true },
  zip: { mime: 'application/zip', pass: true },
  rar: { mime: 'application/vnd.rar', pass: true },
  html: { mime: 'text/html; charset=utf-8', pass: false },
  htm: { mime: 'text/html; charset=utf-8', pass: false },
  css: { mime: 'text/css; charset=utf-8', pass: false },
  js: { mime: 'text/javascript; charset=utf-8', pass: false },
  svg: { mime: 'image/svg+xml', pass: false },
  ico: { mime: 'image/x-icon', pass: false },
};

export function extOf(name: string): string {
  const i = name.lastIndexOf('.');
  return i < 0 ? '' : name.slice(i + 1).toLowerCase();
}

export function mimeFor(name: string): string | null {
  return TYPES[extOf(name)]?.mime ?? null;
}

export function isAllowedUpload(name: string, who: 'admin' | 'pass'): boolean {
  const info = TYPES[extOf(name)];
  return !!info && (who === 'admin' || info.pass);
}

export function allowedExtensions(who: 'admin' | 'pass'): string[] {
  return Object.entries(TYPES)
    .filter(([, info]) => who === 'admin' || info.pass)
    .map(([ext]) => ext);
}

// eslint-disable-next-line no-control-regex
const BAD_CHARS = /[\x00-\x1f\x7f<>:"|?*\\/]/;

/** Validates a single file or folder name. Returns null if it cannot be used safely. */
export function cleanName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const name = raw.normalize('NFC').trim();
  if (!name || name.length > 200 || name.startsWith('.') || name.endsWith('.')) return null;
  if (BAD_CHARS.test(name)) return null;
  return name;
}

/** Splits a relative path like "a/b/c" into validated segments. Returns null on anything suspicious. */
export function cleanSegments(rel: unknown): string[] | null {
  if (rel === undefined || rel === null || rel === '') return [];
  if (typeof rel !== 'string' || rel.length > 2000) return null;
  const parts = rel.split('/').filter((p) => p !== '');
  for (const part of parts) if (cleanName(part) !== part) return null;
  return parts;
}

export interface Resolved {
  abs: string;
  segments: string[];
  stat: fs.Stats | null;
}

/**
 * Maps a visitor/admin supplied relative path onto the storage root without ever leaving it.
 * Symlinks are refused so nothing outside the root can be reached through the volume.
 * A function for `root` is looked up on every call, so one set of routes can serve each person's own folder.
 */
export async function resolveSafe(rootOrGetter: string | (() => string), rel: unknown): Promise<Resolved> {
  const root = typeof rootOrGetter === 'function' ? rootOrGetter() : rootOrGetter;
  const segments = cleanSegments(rel);
  if (!segments) throw new HttpError(400, 'Invalid path');
  let abs = root;
  let stat: fs.Stats | null = await fs.promises.lstat(root);
  for (let i = 0; i < segments.length; i++) {
    abs = path.join(abs, segments[i]!);
    try {
      stat = await fs.promises.lstat(abs);
    } catch {
      // Remaining segments cannot exist either; just keep joining.
      return { abs: path.join(abs, ...segments.slice(i + 1)), segments, stat: null };
    }
    if (stat.isSymbolicLink()) throw new HttpError(400, 'Invalid path');
  }
  return { abs, segments, stat };
}

export async function dirSize(dir: string): Promise<number> {
  let total = 0;
  const entries = await fs.promises.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += await dirSize(full);
    else if (entry.isFile()) total += (await fs.promises.stat(full)).size;
  }
  return total;
}

export function joinRel(...parts: string[]): string {
  return parts.filter(Boolean).join('/');
}
