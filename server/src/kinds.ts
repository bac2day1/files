import { extOf } from './paths.js';

export type Kind = 'text' | 'image' | 'video' | 'pdf' | 'other';

const TEXT = new Set(['txt', 'md', 'csv', 'json', 'log', 'html', 'htm', 'css', 'js', 'svg']);
const RASTER = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'ico']);
const VIDEO = new Set(['mp4', 'webm']);

export function kindOf(name: string): Kind {
  const ext = extOf(name);
  if (TEXT.has(ext)) return 'text';
  if (RASTER.has(ext) || ext === 'svg') return ext === 'svg' ? 'text' : 'image';
  if (VIDEO.has(ext)) return 'video';
  if (ext === 'pdf') return 'pdf';
  return 'other';
}

/** Pictures that are safe to show with an <img> tag from the admin site (SVG can carry script, so it is excluded). */
export const isRaster = (name: string) => RASTER.has(extOf(name));
export const isVideo = (name: string) => VIDEO.has(extOf(name));
export const isTextual = (name: string) => TEXT.has(extOf(name));

/** Formats whose bytes are already compressed, so zipping them again only costs time. */
const PACKED = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'mp4', 'webm', 'pdf', 'zip']);
export const isPacked = (name: string) => PACKED.has(extOf(name));
