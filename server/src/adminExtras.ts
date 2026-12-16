import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import QRCode from 'qrcode';
import { isAnimatedFile } from './animated.js';
import type { Config } from './config.js';
import { convertedPicture, isConvertible, thumbnail, videoThumbnail } from './convert.js';
import { isRaster, isSvg, isVideo, kindOf } from './kinds.js';
import { withExtension, type Library } from './library.js';
import { HttpError, extOf, mimeFor, resolveSafe } from './paths.js';
import type { SearchIndex } from './search.js';
import { sendFile } from './sendFile.js';
import { planZip, sendZip, type ZipItem } from './zip.js';

const HOVER_BYTES = 1536;
const FULL_BYTES = 128 * 1024;
const SANDBOX = "default-src 'none'; sandbox";
const SVG_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; sandbox";
const SVG_PREVIEW_BYTES = 8 * 1024 * 1024;
const HTML_PREVIEW_BYTES = 32 * 1024 * 1024;

async function readHead(abs: string, bytes: number, size: number) {
  const handle = await fs.promises.open(abs, 'r');
  try {
    const buf = Buffer.alloc(Math.min(bytes, size));
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** Read-only helpers for looking at things without downloading them: previews, pictures, video, ZIP and QR codes. */
export function registerAdminExtras(api: FastifyInstance, deps: { config: Config; library: Library; search: SearchIndex; favorites: () => string[] }) {
  const { config, search } = deps;
  const root = () => config.filesDir;

  api.get<{ Querystring: { path?: string; full?: string } }>('/api/peek', async (req, reply) => {
    const target = await resolveSafe(root, req.query.path);
    if (!target.stat) throw new HttpError(404, 'Not found');
    reply.header('Cache-Control', 'private, no-store');
    const base = { size: target.stat.size, mtime: target.stat.mtimeMs };

    if (target.stat.isDirectory()) {
      const dirents = await fs.promises.readdir(target.abs, { withFileTypes: true });
      const visible = dirents.filter((d) => !d.name.startsWith('.') && (d.isDirectory() || d.isFile()));
      const names = visible
        .sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name, undefined, { numeric: true }) : a.isDirectory() ? -1 : 1))
        .slice(0, 8)
        .map((d) => ({ name: d.name, isDir: d.isDirectory() }));
      return {
        kind: 'folder' as const,
        ...base,
        folders: visible.filter((d) => d.isDirectory()).length,
        files: visible.filter((d) => d.isFile()).length,
        names,
      };
    }
    if (!target.stat.isFile()) throw new HttpError(404, 'Not found');

    const name = target.segments.at(-1)!;
    const kind = kindOf(name);
    if (kind === 'image') {
      const animated = await isAnimatedFile(target.abs, name, target.stat.size).catch(() => false);
      return { kind, ...base, animated, converted: isConvertible(name) };
    }
    if (kind !== 'text') return { kind, ...base };

    const limit = req.query.full === '1' ? FULL_BYTES : HOVER_BYTES;
    const head = await readHead(target.abs, limit, target.stat.size);
    if (head.includes(0)) return { kind: 'other' as const, ...base };
    return { kind, ...base, text: new TextDecoder('utf-8').decode(head), truncated: target.stat.size > head.length };
  });

  // Pictures are served when they are plain raster formats, SVG, or something converted below.
  // SVG can hold script, so it only goes out with a locked-down policy (no scripts, no network) and is shown through an <img>.
  // HEIC and Paint.NET files are converted to an ordinary picture first (the original is still what gets downloaded).
  api.get<{ Querystring: { path?: string; v?: string; version?: string; thumb?: string } }>('/api/image', async (req, reply) => {
    const target = await resolveSafe(root, req.query.path);
    if (!target.stat?.isFile()) throw new HttpError(404, 'Picture not found');
    let name = target.segments.at(-1)!;
    let { abs, stat } = target;
    if (req.query.version !== undefined) {
      const archived = await deps.library.versionPath(target.segments.join('/'), req.query.version);
      abs = archived.abs;
      stat = await fs.promises.stat(abs);
      if (archived.record.photoExt) name = withExtension(name, archived.record.photoExt);
    }
    // A version stamp (the file's modified time) makes the picture safe to keep for a day, so list thumbnails load once.
    const cache = req.query.version !== undefined ? 'private, no-store' : req.query.v ? 'private, max-age=86400' : 'private, max-age=60';
    const headers = { 'Cache-Control': cache, 'Content-Security-Policy': SANDBOX };
    if (isSvg(name) && stat.size > SVG_PREVIEW_BYTES) throw new HttpError(413, 'This drawing is too big to preview');
    const thumb = req.query.thumb;
    if ((thumb === '1' || thumb === 'gallery') && isVideo(name)) {
      const cacheDir = path.join(config.dataDir, 'previews');
      const done = await videoThumbnail(cacheDir, abs, stat, name, thumb === 'gallery' ? 'gallery' : 'thumbnail');
      return sendFile(req, reply, done.file, done.stat, { mime: done.mime, fileName: name, headers });
    }
    if (thumb === '1' || thumb === 'gallery' || isConvertible(name)) {
      const cacheDir = path.join(config.dataDir, 'previews');
      const done = thumb === '1' || thumb === 'gallery'
        ? await thumbnail(cacheDir, abs, stat, name, thumb === 'gallery' ? 'gallery' : 'thumbnail')
        : await convertedPicture(cacheDir, abs, stat, name);
      return sendFile(req, reply, done.file, done.stat, { mime: done.mime, fileName: name, headers });
    }
    if (isSvg(name)) {
      return sendFile(req, reply, abs, stat, { mime: 'image/svg+xml', fileName: name, headers: { ...headers, 'Content-Security-Policy': SVG_CSP } });
    }
    if (!isRaster(name)) throw new HttpError(404, 'Picture not found');
    return sendFile(req, reply, abs, stat, { mime: mimeFor(name) ?? 'application/octet-stream', fileName: name, headers });
  });

  // A rendered look at an HTML page for list thumbnails and the hover card. The page runs in a locked box: no network, no cookies, no access to this site.
  api.get<{ Querystring: { path?: string; v?: string } }>('/api/html', async (req, reply) => {
    const target = await resolveSafe(root, req.query.path);
    const name = target.segments.at(-1) ?? '';
    if (!target.stat?.isFile() || !['html', 'htm'].includes(extOf(name))) throw new HttpError(404, 'Page not found');
    if (target.stat.size > HTML_PREVIEW_BYTES) throw new HttpError(413, 'This page is too big to preview');
    reply.removeHeader('X-Frame-Options');
    return sendFile(req, reply, target.abs, target.stat, {
      mime: 'text/html; charset=utf-8',
      fileName: name,
      headers: {
        'Cache-Control': req.query.v ? 'private, max-age=86400' : 'private, no-store',
        'Content-Security-Policy':
          "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'",
      },
    });
  });

  api.get<{ Querystring: { path?: string } }>('/api/media', async (req, reply) => {
    const target = await resolveSafe(root, req.query.path);
    const name = target.segments.at(-1) ?? '';
    if (!target.stat?.isFile() || !isVideo(name)) throw new HttpError(404, 'Video not found');
    return sendFile(req, reply, target.abs, target.stat, {
      mime: mimeFor(name) ?? 'video/mp4',
      fileName: name,
      headers: { 'Cache-Control': 'private, no-store', 'Content-Security-Policy': SANDBOX },
    });
  });

  api.get<{ Querystring: { p?: string | string[]; name?: string } }>('/api/zip', async (req, reply) => {
    const raw = req.query.p === undefined ? [] : Array.isArray(req.query.p) ? req.query.p : [req.query.p];
    if (raw.length === 0 || raw.length > 500) throw new HttpError(400, 'Nothing selected');
    const items: ZipItem[] = [];
    for (const rel of [...new Set(raw)]) {
      const t = await resolveSafe(root, rel);
      if (!t.stat || !(t.stat.isDirectory() || t.stat.isFile())) throw new HttpError(404, 'Something you picked is gone');
      if (t.segments.length === 0) {
        items.push({ abs: t.abs, name: 'Home', isDir: true });
      } else {
        items.push({ abs: t.abs, name: t.segments.at(-1)!, isDir: t.stat.isDirectory() });
      }
    }
    const files = await planZip(items, config.maxZipBytes);
    const single = items.length === 1 ? items[0]!.name : 'Files';
    return sendZip(reply, `${single}.zip`, files);
  });

  api.get<{ Querystring: { q?: string; mode?: string; type?: string; path?: string } }>('/api/search', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const type = req.query.type;
    if (type && !['all', 'text', 'image', 'video', 'pdf', 'other', 'folder'].includes(type)) throw new HttpError(400, 'Unknown type');
    const scope = await resolveSafe(root, req.query.path);
    const out = await search.search(String(req.query.q ?? ''), {
      mode: req.query.mode === 'exact' ? 'exact' : 'smart',
      type,
      scope: scope.segments.join('/'),
    });
    const starred = new Set(deps.favorites());
    return { ...out, hits: out.hits.map((h) => ({ ...h, favorite: starred.has(h.path) })) };
  });

  api.post<{ Body: { text?: string } }>('/api/qr', async (req) => {
    const text = req.body?.text;
    // Only our own links get a code, so this can't be used as a general-purpose generator.
    const ours = typeof text === 'string' && (text.startsWith(`${config.contentOrigin}/`) || text.startsWith(`${config.adminOrigin}/?invite=`));
    if (typeof text !== 'string' || text.length > 2000 || !ours) {
      throw new HttpError(400, 'Only links from this site can become QR codes');
    }
    // Share and upload links carry a small marker in the code, so link stats can tell a scan from a click.
    const coded = text.startsWith(`${config.contentOrigin}/`) ? `${text}${text.includes('?') ? '&' : '?'}qr` : text;
    const [svg, png] = await Promise.all([
      QRCode.toString(coded, { type: 'svg', margin: 2, errorCorrectionLevel: 'M' }),
      QRCode.toDataURL(coded, { margin: 2, width: 640, errorCorrectionLevel: 'M' }),
    ]);
    return { svg, png };
  });
}
