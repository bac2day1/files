import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import type { Auth } from './auth.js';
import type { Config } from './config.js';
import type { Pass, Share, Store } from './db.js';
import { HttpError, allowedExtensions, cleanName, resolveSafe } from './paths.js';
import { CHUNK_BODY_LIMIT, type UploadManager } from './uploads.js';

const MAX_SHARE_SECONDS = 365 * 24 * 3600;
const MAX_PASS_SECONDS = 7 * 24 * 3600;

const newToken = () => crypto.randomBytes(32).toString('base64url');
const newId = () => crypto.randomBytes(6).toString('hex');

export function shareUrl(config: Config, token: string, fileName?: string): string {
  return `${config.contentOrigin}/s/${token}/${fileName ? encodeURIComponent(fileName) : ''}`;
}

export function passUrl(config: Config, token: string): string {
  return `${config.contentOrigin}/u/${token}`;
}

function parseExpiry(value: unknown, max: number, allowNever: boolean): number | null {
  if (value === null || value === undefined) {
    if (allowNever) return null;
    throw new HttpError(400, 'An expiry is required');
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 60 || value > max) {
    throw new HttpError(400, 'Invalid expiry');
  }
  return Date.now() + Math.floor(value) * 1000;
}

function cleanLabel(value: unknown): string {
  return typeof value === 'string' ? value.replace(/[\x00-\x1f]/g, '').trim().slice(0, 80) : '';
}

export function registerAdminApi(
  app: FastifyInstance,
  deps: { config: Config; store: Store; auth: Auth; uploads: UploadManager },
) {
  const { config, store, auth, uploads } = deps;
  const root = config.filesDir;

  app.register(async (api) => {
    api.addHook('onRequest', auth.requireLogin);

    api.get<{ Querystring: { path?: string } }>('/api/files', async (req) => {
      const target = await resolveSafe(root, req.query.path);
      if (!target.stat?.isDirectory()) throw new HttpError(404, 'Folder not found');
      const dirents = await fs.promises.readdir(target.abs, { withFileTypes: true });
      const entries = [];
      for (const d of dirents) {
        if (d.name.startsWith('.') || (!d.isDirectory() && !d.isFile())) continue;
        const st = await fs.promises.stat(path.join(target.abs, d.name));
        entries.push({
          name: d.name,
          type: d.isDirectory() ? ('dir' as const) : ('file' as const),
          size: d.isDirectory() ? 0 : st.size,
          mtime: st.mtimeMs,
        });
      }
      entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name, undefined, { numeric: true }) : a.type === 'dir' ? -1 : 1));
      const fsInfo = await fs.promises.statfs(root);
      return { path: target.segments.join('/'), entries, freeBytes: fsInfo.bavail * fsInfo.bsize, allowed: allowedExtensions('admin') };
    });

    api.post<{ Body: { path?: string; name?: string } }>('/api/folders', async (req) => {
      const name = cleanName(req.body?.name);
      if (!name) throw new HttpError(400, 'That folder name cannot be used');
      const parent = await resolveSafe(root, req.body?.path);
      if (!parent.stat?.isDirectory()) throw new HttpError(404, 'Folder not found');
      try {
        await fs.promises.mkdir(path.join(parent.abs, name));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new HttpError(409, 'Something with that name already exists');
        throw err;
      }
      return { ok: true };
    });

    api.delete<{ Querystring: { path?: string } }>('/api/files', async (req) => {
      const target = await resolveSafe(root, req.query.path);
      if (target.segments.length === 0) throw new HttpError(400, 'Cannot delete the top folder');
      if (!target.stat) throw new HttpError(404, 'Not found');
      await fs.promises.rm(target.abs, { recursive: true, force: true });
      const rel = target.segments.join('/');
      const inside = (p: string) => p === rel || p.startsWith(`${rel}/`);
      store.data.shares = store.data.shares.filter((s) => !inside(s.path));
      store.data.passes = store.data.passes.filter((p) => !inside(p.path));
      await store.save();
      return { ok: true };
    });

    api.get('/api/links', async () => {
      const now = Date.now();
      const shares = [];
      for (const s of store.data.shares) {
        const t = await resolveSafe(root, s.path).catch(() => null);
        const kind = t?.stat?.isDirectory() ? 'folder' : t?.stat?.isFile() ? 'file' : 'missing';
        const name = s.path.split('/').pop() ?? '';
        shares.push({
          id: s.id,
          path: s.path,
          label: s.label,
          kind,
          createdAt: s.createdAt,
          expiresAt: s.expiresAt,
          expired: s.expiresAt !== null && s.expiresAt <= now,
          url: shareUrl(config, s.token, kind === 'file' ? name : undefined),
        });
      }
      const passes = store.data.passes.map((p) => ({
        id: p.id,
        path: p.path,
        label: p.label,
        createdAt: p.createdAt,
        expiresAt: p.expiresAt,
        expired: p.expiresAt <= now,
        url: passUrl(config, p.token),
      }));
      return { shares, passes };
    });

    api.post<{ Body: { path?: string; expiresInSeconds?: number | null; label?: string } }>('/api/shares', async (req) => {
      const target = await resolveSafe(root, req.body?.path);
      if (target.segments.length === 0 || !target.stat || !(target.stat.isDirectory() || target.stat.isFile())) {
        throw new HttpError(404, 'Pick a file or a folder inside the top folder');
      }
      const expiresAt = parseExpiry(req.body?.expiresInSeconds, MAX_SHARE_SECONDS, true);
      const share: Share = {
        id: newId(),
        token: newToken(),
        path: target.segments.join('/'),
        label: cleanLabel(req.body?.label),
        createdAt: Date.now(),
        expiresAt,
      };
      store.data.shares.push(share);
      await store.save();
      return { url: shareUrl(config, share.token, target.stat.isFile() ? target.segments.at(-1) : undefined) };
    });

    api.delete<{ Params: { id: string } }>('/api/shares/:id', async (req) => {
      store.data.shares = store.data.shares.filter((s) => s.id !== req.params.id);
      await store.save();
      return { ok: true };
    });

    api.post<{ Body: { path?: string; expiresInSeconds?: number; label?: string } }>('/api/passes', async (req) => {
      const target = await resolveSafe(root, req.body?.path);
      if (!target.stat?.isDirectory()) throw new HttpError(404, 'Pick a folder');
      const expiresAt = parseExpiry(req.body?.expiresInSeconds, MAX_PASS_SECONDS, false)!;
      const pass: Pass = {
        id: newId(),
        token: newToken(),
        path: target.segments.join('/'),
        label: cleanLabel(req.body?.label),
        createdAt: Date.now(),
        expiresAt,
      };
      store.data.passes.push(pass);
      await store.save();
      return { url: passUrl(config, pass.token), expiresAt };
    });

    api.delete<{ Params: { id: string } }>('/api/passes/:id', async (req) => {
      store.data.passes = store.data.passes.filter((p) => p.id !== req.params.id);
      await store.save();
      return { ok: true };
    });

    api.post<{ Body: { dir?: string; name?: string; size?: number } }>('/api/uploads', async (req) => {
      const dir = await resolveSafe(root, req.body?.dir);
      if (!dir.stat?.isDirectory()) throw new HttpError(404, 'Folder not found');
      const created = await uploads.init(
        { owner: 'admin', kind: 'admin', dirAbs: dir.abs, maxFileBytes: config.maxAdminFileBytes },
        req.body?.name,
        req.body?.size,
      );
      return { ...created, chunkSize: config.chunkSize };
    });

    api.get<{ Params: { id: string } }>('/api/uploads/:id', async (req) => uploads.status(req.params.id, 'admin'));

    api.put<{ Params: { id: string }; Querystring: { offset?: string } }>('/api/uploads/:id', { bodyLimit: CHUNK_BODY_LIMIT }, async (req) => {
      const offset = Number(req.query.offset);
      if (!Number.isInteger(offset) || offset < 0) throw new HttpError(400, 'Invalid offset');
      return uploads.append(req.params.id, 'admin', offset, req.body as Readable);
    });

    api.post<{ Params: { id: string } }>('/api/uploads/:id/complete', async (req) =>
      uploads.complete(req.params.id, 'admin'),
    );

    api.delete<{ Params: { id: string } }>('/api/uploads/:id', async (req) => {
      await uploads.abort(req.params.id, 'admin');
      return { ok: true };
    });
  });
}
