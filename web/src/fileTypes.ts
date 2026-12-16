import type { Entry } from './api';

export type Kind = 'folder' | 'text' | 'code' | 'web' | 'image' | 'video' | 'pdf' | 'data' | 'other';

export interface TypeInfo {
  kind: Kind;
  label: string;
  color: string;
}

const TYPES: Record<string, TypeInfo> = {
  txt: { kind: 'text', label: 'Text', color: '#7c8aa5' },
  md: { kind: 'text', label: 'Markdown', color: '#7c8aa5' },
  log: { kind: 'text', label: 'Log', color: '#7c8aa5' },
  csv: { kind: 'data', label: 'Spreadsheet data', color: '#2fa56a' },
  json: { kind: 'data', label: 'JSON data', color: '#d4a017' },
  xml: { kind: 'data', label: 'XML data', color: '#0ea5a4' },
  html: { kind: 'web', label: 'Web page', color: '#e8743b' },
  htm: { kind: 'web', label: 'Web page', color: '#e8743b' },
  css: { kind: 'code', label: 'Stylesheet', color: '#8b5cf6' },
  js: { kind: 'code', label: 'Script', color: '#d4a017' },
  png: { kind: 'image', label: 'PNG image', color: '#ec5c8d' },
  jpg: { kind: 'image', label: 'JPEG image', color: '#ec5c8d' },
  jpeg: { kind: 'image', label: 'JPEG image', color: '#ec5c8d' },
  gif: { kind: 'image', label: 'GIF image', color: '#ec5c8d' },
  webp: { kind: 'image', label: 'WebP image', color: '#ec5c8d' },
  avif: { kind: 'image', label: 'AVIF image', color: '#ec5c8d' },
  heic: { kind: 'image', label: 'HEIC image', color: '#ec5c8d' },
  heif: { kind: 'image', label: 'HEIF image', color: '#ec5c8d' },
  pdn: { kind: 'image', label: 'Paint.NET image', color: '#ec5c8d' },
  svg: { kind: 'image', label: 'SVG image', color: '#ec5c8d' },
  ico: { kind: 'image', label: 'Icon', color: '#ec5c8d' },
  mp4: { kind: 'video', label: 'MP4 video', color: '#3b82f6' },
  webm: { kind: 'video', label: 'WebM video', color: '#3b82f6' },
  pdf: { kind: 'pdf', label: 'PDF document', color: '#e5484d' },
  docx: { kind: 'text', label: 'Word document', color: '#2b6cd4' },
};

export const FOLDER_TYPE: TypeInfo = { kind: 'folder', label: 'Folder', color: '#f5b83d' };
const OTHER: TypeInfo = { kind: 'other', label: 'File', color: '#8b94a3' };

export const extOf = (name: string) => {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
};

export function typeOf(name: string, isDir = false): TypeInfo {
  if (isDir) return FOLDER_TYPE;
  return TYPES[extOf(name)] ?? OTHER;
}

/** Pictures the server can show as an ordinary image (HEIC and Paint.NET are converted on the way; SVG goes through a locked-down response). */
export const RASTER = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'heic', 'heif', 'pdn', 'svg', 'ico']);
export const isRasterName = (name: string) => RASTER.has(extOf(name));
export const pictureTitle = (name: string) => isRasterName(name) ? name.slice(0, name.lastIndexOf('.')) : name;
export const isSvgName = (name: string) => extOf(name) === 'svg';
export const isVideoName = (name: string) => ['mp4', 'webm'].includes(extOf(name));
export const isHtmlName = (name: string) => ['html', 'htm'].includes(extOf(name));
export const HTML_PREVIEW_BYTES = 32 * 1024 * 1024;

export type SortKey = 'name' | 'type' | 'size' | 'mtime';
export type SortDir = 'asc' | 'desc';

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** Folders always stay above files; the chosen column orders each group. */
export function sortEntries<T extends Pick<Entry, 'name' | 'type' | 'size' | 'mtime'>>(entries: T[], key: SortKey, dir: SortDir): T[] {
  const sign = dir === 'asc' ? 1 : -1;
  return [...entries].sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    const byName = collator.compare(a.name, b.name);
    if (key === 'name') return byName * sign;
    let primary = 0;
    if (key === 'size') primary = a.size - b.size;
    else if (key === 'mtime') primary = a.mtime - b.mtime;
    else primary = collator.compare(typeOf(a.name, false).label, typeOf(b.name, false).label);
    return primary !== 0 ? primary * sign : byName;
  });
}

export function pageTitle(path: string, tab?: string): string {
  const where = path ? path.split('/').filter(Boolean).join(' / ') : tab || 'Home';
  return `Files · ${where}`;
}

/** Converts "1:30", "90", "1m30s" into seconds, or null when it is not a time. */
export function parseTime(input: string): number | null {
  const s = input.trim().toLowerCase();
  if (!s) return null;
  const clock = /^(?:(\d+):)?(\d{1,2}):(\d{1,2})$/.exec(s);
  if (clock) return Number(clock[1] ?? 0) * 3600 + Number(clock[2]) * 60 + Number(clock[3]);
  const words = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/.exec(s);
  if (words && (words[1] || words[2] || words[3])) return Number(words[1] ?? 0) * 3600 + Number(words[2] ?? 0) * 60 + Number(words[3] ?? 0);
  return null;
}
