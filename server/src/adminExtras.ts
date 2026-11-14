import fs from 'node:fs';
import type { FastifyInstance } from 'fastify';
import QRCode from 'qrcode';
import type { Config } from './config.js';
import { isRaster, isVideo, kindOf } from './kinds.js';
import { HttpError, mimeFor, resolveSafe } from './paths.js';
import type { SearchIndex } from './search.js';
import { sendFile } from './sendFile.js';
import { planZip, sendZip, type ZipItem } from './zip.js';

const HOVER_BYTES = 1536;
const FULL_BYTES = 128 * 1024;
const SANDBOX = "default-src 'none'; sandbox";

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
export function registerAdminExtras(api: FastifyInstance, deps: { config: Config; search: SearchIndex }) {
  const { config, search } = deps;
  const root = config.filesDir;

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
    if (kind !== 'text') return { kind, ...base };

    const limit = req.query.full === '1' ? FULL_BYTES : HOVER_BYTES;
    const head = await readHead(target.abs, limit, target.stat.size);
    if (head.includes(0)) return { kind: 'other' as const, ...base };
    return { kind, ...base, text: new TextDecoder('utf-8').decode(head), truncated: target.stat.size > head.length };
  });

  // Pictures are only served when they are plain raster formats; SVG can hold script, so it is shown as text instead.
  api.get<{ Querystring: { path?: string } }>('/api/image', async (req, reply) => {
    const target = await resolveSafe(root, req.query.path);
    const name = target.segments.at(-1) ?? '';
    if (!target.stat?.isFile() || !isRaster(name)) throw new HttpError(404, 'Picture not found');
    return sendFile(req, reply, target.abs, target.stat, {
      mime: mimeFor(name) ?? 'application/octet-stream',
      fileName: name,
      headers: { 'Cache-Control': 'private, max-age=60', 'Content-Security-Policy': SANDBOX },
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
    const single = items.length === 1 ? items[0]!.name : 'TaG Files';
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
    return out;
  });

  api.get('/api/search/status', async () => search.status());

  api.post<{ Body: { text?: string } }>('/api/qr', async (req) => {
    const text = req.body?.text;
    // Only our own links get a code, so this can't be used as a general-purpose generator.
    if (typeof text !== 'string' || text.length > 2000 || !text.startsWith(`${config.contentOrigin}/`)) {
      throw new HttpError(400, 'Only links from this site can become QR codes');
    }
    const [svg, png] = await Promise.all([
      QRCode.toString(text, { type: 'svg', margin: 2, errorCorrectionLevel: 'M' }),
      QRCode.toDataURL(text, { margin: 2, width: 640, errorCorrectionLevel: 'M' }),
    ]);
    return { svg, png };
  });
}
