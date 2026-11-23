import { extOf } from './paths.js';

export type Kind = 'text' | 'image' | 'video' | 'pdf' | 'other';

const TEXT = new Set(['txt', 'md', 'csv', 'json', 'log', 'xml', 'html', 'htm', 'css', 'js', 'svg']);
const RASTER = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'ico']);
const VIDEO = new Set(['mp4', 'webm']);
const CONVERTED = new Set(['heic', 'heif', 'pdn']);

export function kindOf(name: string): Kind {
  const ext = extOf(name);
  if (ext === 'svg') return 'image';
  if (TEXT.has(ext)) return 'text';
  if (RASTER.has(ext) || CONVERTED.has(ext)) return 'image';
  if (VIDEO.has(ext)) return 'video';
  if (ext === 'pdf') return 'pdf';
  return 'other';
}

/** Pictures that are safe to show with an <img> tag from the admin site. SVG qualifies only because an <img> never runs its scripts and the response is sandboxed. */
export const isRaster = (name: string) => RASTER.has(extOf(name));
export const isSvg = (name: string) => extOf(name) === 'svg';
export const isVideo = (name: string) => VIDEO.has(extOf(name));
export const isTextual = (name: string) => TEXT.has(extOf(name));

/** Formats whose bytes are already compressed, so zipping them again only costs time. */
const PACKED = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'heic', 'heif', 'mp4', 'webm', 'pdf', 'docx']);
const ARCHIVES = ['zip', 'rar'];
export const isArchive = (name: string) => ARCHIVES.includes(extOf(name));
export const isPacked = (name: string) => {
  const ext = extOf(name);
  return PACKED.has(ext) || ARCHIVES.includes(ext);
};
export const isDocx = (name: string) => extOf(name) === 'docx';
