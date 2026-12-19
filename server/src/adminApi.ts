import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { registerAdminExtras } from './adminExtras.js';
import { downloadPicture } from './convert.js';
import { registerPhotoRoutes } from './photoRoutes.js';
import { registerPeople } from './people.js';
import type { Auth } from './auth.js';
import type { Config } from './config.js';
import type { Pass, Share, Store } from './db.js';
import { revOf, withExtension, type Library } from './library.js';
import { isTextual } from './kinds.js';
import { checkPhotoMatch, photoMergeHooks } from './photoMerge.js';
import type { DocNode } from './docx.js';
import { HttpError, allowedExtensions, cleanName, cleanSegments, isAllowedUpload, resolveSafe } from './paths.js';
import { sendFile } from './sendFile.js';
import type { SearchIndex } from './search.js';
import type { Geo } from './geo.js';
import { RANGES, type RangeKey } from './stats.js';
import { currentTenant } from './tenants.js';
import { baseOf, exists, isInside, moveAcross, parentOf, uniqueName } from './tree.js';
import { CHUNK_BODY_LIMIT, type Conflict, type UploadManager } from './uploads.js';

const MAX_SHARE_SECONDS = 365 * 24 * 3600;
const MAX_PASS_SECONDS = 7 * 24 * 3600;
const PREVIEW_SECONDS = 600;
const MAX_BATCH_FILES = 500;

const DAY_MS = 24 * 3600 * 1000;
const RANGE_MS: Record<string, number> = { day: DAY_MS, week: 7 * DAY_MS, month: 30 * DAY_MS };
const ACTIVITY_GROUPS: Record<string, string[]> = {
  uploads: ['upload', 'pass-upload', 'replace', 'approve', 'reject'],
  changes: ['rename', 'move', 'delete', 'restore', 'restore-version', 'edit'],
  sharing: ['share', 'upload-link'],
  security: ['passkey-added', 'passkey-removed', 'passkey-login', 'codes-off', 'codes-on', 'user-added', 'user-invited', 'user-disabled', 'user-enabled', 'user-removed', 'user-passkey-removed'],
};

const newToken = () => crypto.randomBytes(32).toString('base64url');
const newId = () => crypto.randomBytes(6).toString('hex');
/** Upload sessions are tagged with the person who started them, so nobody can touch another person's upload. */
const mine = () => `admin:${currentTenant().id}`;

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

function cleanMessage(value: unknown): string {
  return typeof value === 'string' ? value.replace(/[\x00-\x08\x0b-\x1f]/g, '').trim().slice(0, 300) : '';
}

/** Turns what the owner ticked into a clean list of extensions that uploads are allowed to use at all. */
export function cleanTypes(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new HttpError(400, 'Invalid file types');
  const allowed = new Set(allowedExtensions('pass'));
  const picked = [...new Set(value.map((v) => String(v).toLowerCase().replace(/^\./, '')))];
  if (picked.some((e) => !allowed.has(e))) throw new HttpError(400, 'One of those file types is not allowed for upload links');
  return picked.length === 0 || picked.length === allowed.size ? undefined : picked;
}

export function registerAdminApi(
  app: FastifyInstance,
  deps: { config: Config; store: Store; auth: Auth; uploads: UploadManager; library: Library; search: SearchIndex; geo: Geo; onChange?: () => void },
) {
  const { config, store, auth, uploads, library } = deps;
  const changed = () => deps.onChange?.();
  const root = () => config.filesDir;

  app.register(async (api) => {
    api.addHook('onRequest', auth.requireLogin);
    api.addHook('preValidation', auth.rejoin);
    registerAdminExtras(api, { config, library, search: deps.search, favorites: () => store.data.favorites });
    const photos = registerPhotoRoutes(api);
    registerPeople(api);

    // Open tabs listen here and refresh themselves when anything in this person's drive changes.
    api.get('/api/events', async (req, reply) => {
      const live = req.tenant!.live;
      const stream = new PassThrough();
      reply.header('Content-Type', 'text/event-stream').header('Cache-Control', 'no-store, no-transform').header('X-Accel-Buffering', 'no');
      stream.write('retry: 3000\n\n');
      const stop = live.subscribe(() => stream.write('data: changed\n\n'));
      const beat = setInterval(() => stream.write(': keep-alive\n\n'), 25000);
      req.raw.on('close', () => {
        stop();
        clearInterval(beat);
        stream.end();
      });
      return reply.send(stream);
    });
    /** Resolves starred paths, quietly forgetting ones that no longer exist. */
    async function liveFavorites() {
      const live = [];
      const keep: string[] = [];
      for (const rel of store.data.favorites) {
        const t = await resolveSafe(root, rel).catch(() => null);
        if (!t?.stat || !(t.stat.isDirectory() || t.stat.isFile())) continue;
        keep.push(rel);
        live.push({
          path: rel,
          dir: parentOf(rel),
          name: t.segments.at(-1)!,
          type: t.stat.isDirectory() ? ('dir' as const) : ('file' as const),
          size: t.stat.isDirectory() ? 0 : t.stat.size,
          mtime: t.stat.mtimeMs,
        });
      }
      if (keep.length !== store.data.favorites.length) {
        store.data.favorites = keep;
        await store.save();
      }
      return live;
    }

    api.get<{ Querystring: { path?: string } }>('/api/files', async (req) => {
      const target = await resolveSafe(root, req.query.path);
      if (!target.stat?.isDirectory()) throw new HttpError(404, 'Folder not found');
      const here = target.segments.join('/');
      const starred = new Set(store.data.favorites);
      const opens = currentTenant().stats.opens();
      const dirents = await fs.promises.readdir(target.abs, { withFileTypes: true });
      const earlier = new Map<string, number>();
      for (const v of store.data.versions) if (!v.trashId) earlier.set(v.path, (earlier.get(v.path) ?? 0) + 1);
      const entries = [];
      for (const d of dirents) {
        if (d.name.startsWith('.') || (!d.isDirectory() && !d.isFile())) continue;
        const st = await fs.promises.stat(path.join(target.abs, d.name));
        const rel = here ? `${here}/${d.name}` : d.name;
        entries.push({
          name: d.name,
          type: d.isDirectory() ? ('dir' as const) : ('file' as const),
          size: d.isDirectory() ? 0 : st.size,
          mtime: st.mtimeMs,
          favorite: starred.has(rel),
          ...(opens.get(rel) ? { opens: opens.get(rel) } : {}),
          ...(d.isFile() && earlier.has(rel) ? { versions: earlier.get(rel)! + 1 } : {}),
        });
      }
      entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name, undefined, { numeric: true }) : a.type === 'dir' ? -1 : 1));
      const fsInfo = await fs.promises.statfs(root());
      return {
        path: here,
        entries,
        favorites: await liveFavorites(),
        freeBytes: fsInfo.bavail * fsInfo.bsize,
        allowed: allowedExtensions('admin'),
      };
    });

    api.get<{ Querystring: { path?: string } }>('/api/folders', async (req) => {
      const target = await resolveSafe(root, req.query.path);
      if (!target.stat?.isDirectory()) throw new HttpError(404, 'Folder not found');
      const dirents = await fs.promises.readdir(target.abs, { withFileTypes: true });
      const folders = dirents.filter((d) => d.isDirectory() && !d.name.startsWith('.')).map((d) => d.name);
      folders.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      return { folders };
    });

    api.get<{ Querystring: { path?: string; format?: string } }>('/api/download', async (req, reply) => {
      const target = await resolveSafe(root, req.query.path);
      if (!target.stat?.isFile()) throw new HttpError(404, 'File not found');
      if (req.query.format !== undefined) return downloadPicture(req, reply, config.dataDir, target.abs, target.stat, target.segments.at(-1)!, req.query.format);
      return sendFile(req, reply, target.abs, target.stat, {
        mime: 'application/octet-stream',
        download: true,
        fileName: target.segments.at(-1)!,
        headers: { 'Cache-Control': 'private, no-store' },
      });
    });

    api.post<{ Body: { path?: string; favorite?: boolean } }>('/api/favorites', async (req) => {
      const target = await resolveSafe(root, req.body?.path);
      if (target.segments.length === 0 || !target.stat || !(target.stat.isDirectory() || target.stat.isFile())) {
        throw new HttpError(404, 'Pick a file or a folder inside the top folder');
      }
      const rel = target.segments.join('/');
      const rest = store.data.favorites.filter((f) => f !== rel);
      store.data.favorites = req.body?.favorite === false ? rest : [...rest, rel];
      await store.save();
      return { ok: true };
    });

    const followMove = (from: string, to: string) => {
      library.followMove(from, to);
      currentTenant().stats.followMove(from, to);
    };

    const recordRename = (from: string, to: string, stat: fs.Stats) => {
      followMove(from, to);
      if (stat.isFile()) photos.renamed(from, to, revOf(stat));
      store.log('rename', to, `from ${from}`);
    };

    api.post<{ Body: { path?: string; name?: string; quickPhoto?: boolean; draft?: string } }>('/api/rename', async (req) => {
      const target = await resolveSafe(root, req.body?.path);
      if (target.segments.length === 0) throw new HttpError(400, 'Cannot rename the top folder');
      if (!target.stat) throw new HttpError(404, 'Not found');
      const from = target.segments.join('/');
      const quick = req.body?.quickPhoto === true;
      if (quick && !target.stat.isFile()) throw new HttpError(400, 'Choose a picture.');
      let name = cleanName(quick ? await photos.quickName(from, target.abs, target.stat, req.body.draft) : req.body?.name);
      if (!name) throw new HttpError(400, 'That name cannot be used');
      if (target.stat.isFile() && !isAllowedUpload(name, 'admin')) throw new HttpError(415, 'That file type is not allowed here');
      if (quick) name = await uniqueName(path.dirname(target.abs), name, '', baseOf(from));
      const to = [...target.segments.slice(0, -1), name].join('/');
      if (from === to) return { ok: true, path: to };
      const dest = path.join(path.dirname(target.abs), name);
      const clash = await fs.promises.lstat(dest).catch(() => null);
      // Same inode means a case-only rename on a case-insensitive disk, which is fine.
      if (clash && !(clash.ino === target.stat.ino && clash.dev === target.stat.dev)) {
        throw new HttpError(409, 'Something with that name already exists');
      }
      if (quick) {
        const current = await resolveSafe(root, from);
        if (!current.stat || revOf(current.stat) !== revOf(target.stat)) throw new HttpError(409, 'Picture changed. Reopen it to rename.');
      }
      await fs.promises.rename(target.abs, dest);
      recordRename(from, to, target.stat);
      await store.save();
      changed();
      return { ok: true, path: to };
    });

    type DateItem = { path: string; rev?: string; name?: string };
    api.post<{ Body: { items?: DateItem[]; apply?: boolean } }>('/api/rename-by-date', { bodyLimit: 512 * 1024 }, async (req) => {
      const items = req.body?.items;
      const apply = req.body?.apply === true;
      if (!Array.isArray(items) || !items.length || items.length > MAX_BATCH_FILES ||
          items.some((item) => typeof item?.path !== 'string' || (apply && (typeof item.rev !== 'string' || typeof item.name !== 'string')))) {
        throw new HttpError(400, 'Choose up to 500 files and preview their names first.');
      }
      const { metadata } = currentTenant();
      const rows: ({ path: string; name: string; rev: string } | { path: string; reason: string })[] = [];
      for (const item of items) {
        try {
          const target = await resolveSafe(root, item.path);
          if (!target.stat) throw new HttpError(404, 'Not found');
          if (!target.stat.isFile()) throw new HttpError(400, 'Folder');
          const from = target.segments.join('/');
          const original = baseOf(from);
          if (/^\d{4}\.\d\d\.\d\d - /.test(original)) throw new HttpError(409, 'Already dated');
          const rev = revOf(target.stat);
          if (apply && item.rev !== rev) throw new HttpError(409, 'File changed since preview');
          const date = await metadata.dateTaken(target.abs);
          if (!date) throw new HttpError(422, 'No Date Taken');
          const name = `${date} - ${original}`;
          const to = [...target.segments.slice(0, -1), name].join('/');
          if (!cleanSegments(to) || Buffer.byteLength(name) > 255) throw new HttpError(400, 'Name too long');
          const dest = path.join(path.dirname(target.abs), name);
          if (await exists(dest)) throw new HttpError(409, 'Name already taken');
          if (apply) {
            const current = await resolveSafe(root, from);
            if (item.name !== name || !current.stat?.isFile() || revOf(current.stat) !== rev) throw new HttpError(409, 'File changed since preview');
            // Claim the new name exclusively, even if another upload races the preview.
            await fs.promises.link(target.abs, dest);
            try {
              await fs.promises.unlink(target.abs);
            } catch (err) {
              await fs.promises.unlink(dest);
              throw err;
            }
            recordRename(from, to, target.stat);
          }
          rows.push({ path: from, name, rev });
        } catch (err) {
          const reason = err instanceof HttpError ? err.message : (err as NodeJS.ErrnoException).code === 'EEXIST'
            ? 'Name already taken' : apply ? 'Could not rename this file' : 'Could not read Date Taken';
          rows.push({ path: item.path, reason });
        }
      }
      if (apply && rows.some((row) => 'name' in row)) {
        await store.save();
        changed();
      }
      return { rows };
    });

    api.post<{ Body: { paths?: string[]; dest?: string; confirmShared?: boolean } }>('/api/move', async (req) => {
      const paths = req.body?.paths;
      if (!Array.isArray(paths) || paths.length === 0 || paths.length > 500) throw new HttpError(400, 'Nothing to move');
      const dest = await resolveSafe(root, req.body?.dest);
      if (!dest.stat?.isDirectory()) throw new HttpError(404, 'Destination folder not found');
      const destRel = dest.segments.join('/');

      const now = Date.now();
      const exposed = store.data.shares.some(
        (s) => s.label !== '__preview' && !s.names && (s.expiresAt === null || s.expiresAt > now) && isInside(destRel, s.path),
      );
      if (exposed && req.body?.confirmShared !== true) return { moved: [], failed: [], needsConfirm: true };

      const moved: string[] = [];
      const failed: { path: string; error: string }[] = [];
      for (const raw of [...new Set(paths)]) {
        try {
          const src = await resolveSafe(root, raw);
          if (src.segments.length === 0 || !src.stat) throw new HttpError(404, 'Not found');
          const from = src.segments.join('/');
          const name = src.segments.at(-1)!;
          if (parentOf(from) === destRel) continue;
          if (isInside(destRel, from)) throw new HttpError(400, 'A folder cannot go inside itself');
          const to = destRel ? `${destRel}/${name}` : name;
          if (await fs.promises.lstat(path.join(dest.abs, name)).catch(() => null)) {
            throw new HttpError(409, 'Something with that name is already there');
          }
          await fs.promises.rename(src.abs, path.join(dest.abs, name));
          followMove(from, to);
          store.log('move', to, `from ${from}`);
          moved.push(to);
        } catch (err) {
          failed.push({ path: String(raw), error: err instanceof HttpError ? err.message : 'Could not move this' });
        }
      }
      await store.save();
      changed();
      return { moved, failed, needsConfirm: false };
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
      const item = await library.trash(String(req.query.path ?? ''));
      changed();
      return { ok: true, trashed: [item.id] };
    });

    /** Deletes several things at once. Everything goes to Trash, and the returned ids let the page offer Undo. */
    api.post<{ Body: { paths?: string[] } }>('/api/delete', async (req) => {
      const paths = req.body?.paths;
      if (!Array.isArray(paths) || paths.length === 0 || paths.length > 500) throw new HttpError(400, 'Nothing to delete');
      const trashed: string[] = [];
      const failed: { path: string; error: string }[] = [];
      for (const p of [...new Set(paths.map(String))]) {
        try {
          trashed.push((await library.trash(p)).id);
        } catch (err) {
          failed.push({ path: p, error: err instanceof HttpError ? err.message : 'Could not delete this' });
        }
      }
      changed();
      return { trashed, failed };
    });

    api.get('/api/trash', async () => {
      const items = [...store.data.trash].sort((a, b) => b.deletedAt - a.deletedAt);
      const days = store.data.settings.trashDays;
      const versionCounts = new Map<string, number>();
      for (const v of store.data.versions) if (v.trashId) versionCounts.set(v.trashId, (versionCounts.get(v.trashId) ?? 0) + 1);
      return {
        items: items.map((t) => ({
          ...t,
          purgeAt: days ? t.deletedAt + days * 24 * 3600 * 1000 : null,
          versions: versionCounts.get(t.id) ?? 0,
        })),
        trashDays: days,
        totalBytes: items.reduce((n, t) => n + t.size, 0),
      };
    });

    /** Scans the versions folder for copies whose file is gone. `dryRun` only reports what would be removed. */
    api.post<{ Body: { dryRun?: boolean } | undefined }>('/api/versions/cleanup', async (req) => {
      const report = await library.tidyVersions({ dryRun: req.body?.dryRun !== false, graceMs: 0, identical: true });
      if (req.body?.dryRun === false) changed();
      return report;
    });

    api.get<{ Params: { id: string } }>('/api/trash/:id/versions', async (req) => {
      const item = store.data.trash.find((t) => t.id === req.params.id);
      if (!item) throw new HttpError(404, 'That item is no longer in Trash');
      return {
        versions:
          item.type === 'file'
            ? library.trashVersions(item.id).map(({ id, savedAt, replacedAt, size, reason, photoNote, photoExt }) => ({ id, savedAt, replacedAt, size, reason, photoNote, photoExt }))
            : [],
      };
    });

    api.get<{ Params: { id: string }; Querystring: { version?: string } }>('/api/trash/:id/versions/download', async (req, reply) => {
      const { abs, record, item } = await library.trashVersionPath(req.params.id, String(req.query.version ?? ''));
      const stat = await fs.promises.stat(abs);
      return sendFile(req, reply, abs, stat, {
        mime: 'application/octet-stream',
        download: true,
        fileName: record.photoExt ? withExtension(item.name, record.photoExt) : item.name,
        headers: { 'Cache-Control': 'private, no-store' },
      });
    });

    api.post<{ Params: { id: string }; Body: { version?: string } | undefined }>('/api/trash/:id/restore', async (req) => {
      const version = typeof req.body?.version === 'string' ? req.body.version : undefined;
      const out = await library.restore(req.params.id, version);
      changed();
      return out;
    });

    api.delete<{ Params: { id: string } }>('/api/trash/:id', async (req) => {
      await library.purge(req.params.id);
      await store.save();
      return { ok: true };
    });

    api.delete('/api/trash', async () => ({ removed: await library.emptyTrash() }));

    api.get('/api/settings', async () => ({ ...store.data.settings }));

    api.put<{ Body: { trashDays?: number } }>('/api/settings', async (req) => {
      const days = req.body?.trashDays;
      if (typeof days !== 'number' || !Number.isInteger(days) || days < 0 || days > 3650) throw new HttpError(400, 'Choose between 0 (keep forever) and 3650 days');
      store.data.settings.trashDays = days;
      await store.save();
      await library.pruneTrash();
      return { ...store.data.settings };
    });

    api.get<{ Querystring: { path?: string } }>('/api/versions', async (req) => {
      const target = await resolveSafe(root, req.query.path);
      if (!target.stat?.isFile()) throw new HttpError(404, 'File not found');
      return {
        versions: library.versionsFor(target.segments.join('/')).map(({ id, savedAt, replacedAt, size, reason, photoNote, photoExt }) => ({ id, savedAt, replacedAt, size, reason, photoNote, photoExt })),
        current: { size: target.stat.size, mtime: target.stat.mtimeMs, photoNote: library.photoNote(target.segments.join('/'), target.stat) },
        textual: isTextual(target.segments.at(-1)!),
      };
    });

    api.get<{ Querystring: { path?: string } }>('/api/text', async (req, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const target = await resolveSafe(root, req.query.path);
      return library.readText(target.segments.join('/'));
    });

    api.put<{ Body: { path?: string; text?: string; rev?: string; force?: boolean } }>('/api/text', { bodyLimit: 3 * 1024 * 1024 }, async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      const { path: rel, text, rev, force } = req.body ?? {};
      if (typeof text !== 'string' || typeof rev !== 'string') throw new HttpError(400, 'Nothing to save');
      const target = await resolveSafe(root, rel);
      const out = await library.writeText(target.segments.join('/'), text, rev, force === true);
      if (out.changed) changed();
      return out;
    });

    api.get<{ Querystring: { path?: string } }>('/api/docx', async (req, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const target = await resolveSafe(root, req.query.path);
      return library.readDocx(target.segments.join('/'));
    });

    api.put<{ Body: { path?: string; doc?: DocNode; rev?: string; force?: boolean } }>('/api/docx', { bodyLimit: 12 * 1024 * 1024 }, async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      const { path: rel, doc, rev, force } = req.body ?? {};
      if (!doc || typeof doc !== 'object' || typeof rev !== 'string') throw new HttpError(400, 'Nothing to save');
      const target = await resolveSafe(root, rel);
      const out = await library.writeDocx(target.segments.join('/'), doc, rev, force === true);
      if (out.changed) changed();
      return out;
    });

    api.get<{ Querystring: { path?: string; id?: string } }>('/api/versions/text', async (req, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const target = await resolveSafe(root, req.query.path);
      return { text: await library.readVersionText(target.segments.join('/'), String(req.query.id ?? '')) };
    });

    api.get<{ Querystring: { path?: string; id?: string } }>('/api/versions/download', async (req, reply) => {
      const target = await resolveSafe(root, req.query.path);
      const { abs, record } = await library.versionPath(target.segments.join('/'), String(req.query.id ?? ''));
      const stat = await fs.promises.stat(abs);
      return sendFile(req, reply, abs, stat, {
        mime: 'application/octet-stream',
        download: true,
        fileName: record.photoExt ? withExtension(target.segments.at(-1)!, record.photoExt) : target.segments.at(-1)!,
        headers: { 'Cache-Control': 'private, no-store' },
      });
    });

    api.post<{ Body: { path?: string; id?: string } }>('/api/versions/restore', async (req) => {
      const target = await resolveSafe(root, req.body?.path);
      const from = target.segments.join('/');
      const restored = await library.restoreVersion(from, String(req.body?.id ?? ''));
      if (restored !== from) currentTenant().stats.followMove(from, restored);
      changed();
      return { ok: true, path: restored };
    });

    api.delete<{ Querystring: { path?: string; id?: string } }>('/api/versions', async (req) => {
      const target = await resolveSafe(root, req.query.path);
      await library.deleteVersion(target.segments.join('/'), String(req.query.id ?? ''));
      return { ok: true };
    });

    api.get<{ Querystring: { offset?: string; limit?: string; q?: string; group?: string; range?: string } }>('/api/activity', async (req) => {
      const now = Date.now();
      const offset = Math.max(0, Math.floor(Number(req.query.offset) || 0));
      const limit = Math.min(200, Math.max(1, Math.floor(Number(req.query.limit) || 40)));
      const kinds = ACTIVITY_GROUPS[req.query.group ?? ''];
      const since = RANGE_MS[req.query.range ?? ''] ? now - RANGE_MS[req.query.range ?? '']! : 0;
      const words = (req.query.q ?? '').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
      const matches = store.data.activity.filter((a) => {
        if (kinds && !kinds.includes(a.kind)) return false;
        if (a.at < since) return false;
        if (words.length === 0) return true;
        const hay = `${a.path} ${a.detail ?? ''} ${a.kind}`.toLowerCase();
        return words.every((w) => hay.includes(w));
      });
      const total = matches.length;
      const items = matches.slice(Math.max(0, total - offset - limit), total - offset).reverse();
      return { items, total, hasMore: offset + items.length < total };
    });

    api.get('/api/links', async () => {
      const now = Date.now();
      const sums = currentTenant().stats.summaries(now);
      const statsOf = (id: string) => sums.get(id) ?? { views: 0, visitors: 0, uploads: 0, spark: new Array<number>(14).fill(0) };
      const shares = [];
      for (const s of store.data.shares) {
        const t = await resolveSafe(root, s.path).catch(() => null);
        const kind = s.names ? 'selection' : t?.stat?.isDirectory() ? 'folder' : t?.stat?.isFile() ? 'file' : 'missing';
        const name = s.path.split('/').pop() ?? '';
        shares.push({
          id: s.id,
          path: s.path,
          label: s.label,
          kind,
          names: s.names,
          createdAt: s.createdAt,
          expiresAt: s.expiresAt,
          expired: s.expiresAt !== null && s.expiresAt <= now,
          url: shareUrl(config, s.token, kind === 'file' ? name : undefined),
          stats: statsOf(s.id),
        });
      }
      const passes = store.data.passes.map((p) => ({
        id: p.id,
        path: p.path,
        label: p.label,
        message: p.message ?? '',
        allowedTypes: p.allowedTypes ?? null,
        approval: p.approval === true,
        createdAt: p.createdAt,
        expiresAt: p.expiresAt,
        expired: p.expiresAt <= now,
        url: passUrl(config, p.token),
        stats: statsOf(p.id),
      }));
      return { shares, passes };
    });

    /** Visits for one file or folder (from every link that reaches it), one link, or all links together. */
    api.get<{ Querystring: { path?: string; link?: string; range?: string; tz?: string } }>('/api/stats', async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      const range = (RANGES as string[]).includes(req.query.range ?? '') ? (req.query.range as RangeKey) : '7d';
      const tz = Math.max(-840, Math.min(840, Math.round(Number(req.query.tz) || 0)));
      const d = store.data;
      const nameOf = (id: string) => {
        const s = d.shares.find((x) => x.id === id && x.label !== '__preview');
        if (s) return { name: s.label || (s.names ? `${s.names.length} picked items` : s.path.split('/').pop() || 'Home'), kind: s.names ? 'selection' : 'share' };
        const p = d.passes.find((x) => x.id === id);
        if (p) return { name: p.label || p.path.split('/').pop() || 'Home', kind: 'request' };
        return undefined;
      };
      let scope: { path?: string; dir?: boolean; link?: string } = {};
      if (req.query.link !== undefined) {
        if (!nameOf(req.query.link)) throw new HttpError(404, 'That link no longer exists');
        scope = { link: req.query.link };
      } else if (req.query.path !== undefined) {
        const t = await resolveSafe(root, req.query.path);
        if (!t.stat) throw new HttpError(404, 'Not found');
        scope = { path: t.segments.join('/'), dir: t.stat.isDirectory() };
      }
      return { ...currentTenant().stats.report(scope, range, tz, nameOf), geo: deps.geo.ready };
    });

    api.post<{ Body: { path?: string; expiresInSeconds?: number | null; label?: string; viaFolder?: boolean } }>('/api/shares', async (req) => {
      const target = await resolveSafe(root, req.body?.path);
      if (target.segments.length === 0 || !target.stat || !(target.stat.isDirectory() || target.stat.isFile())) {
        throw new HttpError(404, 'Pick a file or a folder inside the top folder');
      }
      const expiresAt = parseExpiry(req.body?.expiresInSeconds, MAX_SHARE_SECONDS, true);

      if (req.body?.viaFolder === true && target.stat.isFile()) {
        // Reuse the folder's own link when it lasts at least as long, so one folder keeps one address.
        const folder = target.segments.slice(0, -1).join('/');
        if (!folder) throw new HttpError(400, 'Move this file into a folder first, or share only this file');
        const outlasts = (s: Share) => s.expiresAt === null || (expiresAt !== null && s.expiresAt >= expiresAt);
        const now = Date.now();
        let share = store.data.shares.find(
          (s) => s.path === folder && s.label !== '__preview' && (s.expiresAt === null || s.expiresAt > now) && outlasts(s),
        );
        if (!share) {
          share = { id: newId(), token: newToken(), path: folder, label: cleanLabel(req.body?.label), createdAt: now, expiresAt };
          store.data.shares.push(share);
          store.log('share', folder, 'folder link');
          await store.save();
        }
        return { url: shareUrl(config, share.token, target.segments.at(-1)) };
      }

      const share: Share = {
        id: newId(),
        token: newToken(),
        path: target.segments.join('/'),
        label: cleanLabel(req.body?.label),
        createdAt: Date.now(),
        expiresAt,
      };
      store.data.shares.push(share);
      store.log('share', share.path);
      await store.save();
      return { url: shareUrl(config, share.token, target.stat.isFile() ? target.segments.at(-1) : undefined) };
    });

    api.post<{ Body: { paths?: string[]; expiresInSeconds?: number | null; label?: string } }>('/api/shares/selection', async (req) => {
      const raw = req.body?.paths;
      if (!Array.isArray(raw) || raw.length === 0 || raw.length > 500) throw new HttpError(400, 'Pick something to share');
      const expiresAt = parseExpiry(req.body?.expiresInSeconds, MAX_SHARE_SECONDS, true);

      const names: string[] = [];
      let folder: string | null = null;
      for (const p of [...new Set(raw)]) {
        const t = await resolveSafe(root, p);
        if (t.segments.length === 0 || !t.stat || !(t.stat.isDirectory() || t.stat.isFile())) throw new HttpError(404, 'Something you picked is no longer here');
        const parent = t.segments.slice(0, -1).join('/');
        if (folder !== null && parent !== folder) throw new HttpError(400, 'Pick items from one folder at a time');
        folder = parent;
        names.push(t.segments.at(-1)!);
      }
      const where = folder ?? '';
      const dir = await resolveSafe(root, where);
      const everything = (await fs.promises.readdir(dir.abs, { withFileTypes: true }))
        .filter((d) => !d.name.startsWith('.') && (d.isDirectory() || d.isFile()))
        .map((d) => d.name);
      const now = Date.now();

      if (where && everything.every((n) => names.includes(n))) {
        // The whole folder was picked, so share the folder itself and keep one address per folder.
        const outlasts = (s: Share) => s.expiresAt === null || (expiresAt !== null && s.expiresAt >= expiresAt);
        let share = store.data.shares.find(
          (s) => s.path === where && !s.names && s.label !== '__preview' && (s.expiresAt === null || s.expiresAt > now) && outlasts(s),
        );
        if (!share) {
          share = { id: newId(), token: newToken(), path: where, label: cleanLabel(req.body?.label), createdAt: now, expiresAt };
          store.data.shares.push(share);
          store.log('share', where, 'folder link');
          await store.save();
        }
        return { url: shareUrl(config, share.token), whole: true, count: names.length };
      }

      const share: Share = {
        id: newId(),
        token: newToken(),
        path: where,
        label: cleanLabel(req.body?.label),
        createdAt: now,
        expiresAt,
        names: names.sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
      };
      store.data.shares.push(share);
      store.log('share', where, `${names.length} selected ${names.length === 1 ? 'item' : 'items'}`);
      await store.save();
      return { url: shareUrl(config, share.token), whole: false, count: names.length };
    });

    /** Preview links are per folder, so every file opened from one folder shares one address and relative links work. */
    api.post<{ Body: { path?: string } }>('/api/preview', async (req) => {
      const target = await resolveSafe(root, req.body?.path);
      if (target.segments.length === 0 || !target.stat?.isFile()) throw new HttpError(404, 'File not found');
      const folder = parentOf(target.segments.join('/'));
      const now = Date.now();
      store.data.shares = store.data.shares.filter((s) => s.label !== '__preview' || (s.expiresAt !== null && s.expiresAt > now));
      let share = store.data.shares.find((s) => s.label === '__preview' && s.path === folder);
      if (!share) {
        share = { id: newId(), token: newToken(), path: folder, label: '__preview', createdAt: now, expiresAt: now };
        store.data.shares.push(share);
      }
      share.expiresAt = now + PREVIEW_SECONDS * 1000;
      await store.save();
      return { url: shareUrl(config, share.token, target.segments.at(-1)) };
    });

    api.delete<{ Params: { id: string } }>('/api/shares/:id', async (req) => {
      store.data.shares = store.data.shares.filter((s) => s.id !== req.params.id);
      await store.save();
      return { ok: true };
    });

    api.post<{ Body: { path?: string; expiresInSeconds?: number; label?: string; message?: string; allowedTypes?: string[]; approval?: boolean } }>('/api/passes', async (req) => {
      const target = await resolveSafe(root, req.body?.path);
      if (!target.stat?.isDirectory()) throw new HttpError(404, 'Pick a folder');
      const expiresAt = parseExpiry(req.body?.expiresInSeconds, MAX_PASS_SECONDS, false)!;
      const allowedTypes = cleanTypes(req.body?.allowedTypes);
      const message = cleanMessage(req.body?.message);
      const pass: Pass = {
        id: newId(),
        token: newToken(),
        path: target.segments.join('/'),
        label: cleanLabel(req.body?.label),
        createdAt: Date.now(),
        expiresAt,
        ...(message ? { message } : {}),
        ...(allowedTypes ? { allowedTypes } : {}),
        ...(req.body?.approval === true ? { approval: true } : {}),
      };
      store.data.passes.push(pass);
      store.log('upload-link', pass.path, pass.approval ? 'needs approval' : undefined);
      await store.save();
      return { url: passUrl(config, pass.token), expiresAt };
    });

    api.delete<{ Params: { id: string } }>('/api/passes/:id', async (req) => {
      store.data.passes = store.data.passes.filter((p) => p.id !== req.params.id);
      await store.save();
      return { ok: true };
    });

    // ---- Uploads waiting for the owner's OK ----
    const incomingFiles = async () => {
      const out: { id: string; passId: string; name: string; size: number; at: number; folder: string; label: string; canApprove: boolean }[] = [];
      const ids = await fs.promises.readdir(config.incomingDir).catch(() => [] as string[]);
      for (const passId of ids) {
        const pass = store.data.passes.find((p) => p.id === passId);
        const files = await fs.promises.readdir(path.join(config.incomingDir, passId), { withFileTypes: true }).catch(() => []);
        for (const f of files) {
          if (!f.isFile() || f.name.startsWith('.')) continue;
          const st = await fs.promises.stat(path.join(config.incomingDir, passId, f.name));
          out.push({
            id: `${passId}/${f.name}`,
            passId,
            name: f.name,
            size: st.size,
            at: st.mtimeMs,
            folder: pass?.path ?? '',
            label: pass?.label ?? '',
            canApprove: !!pass,
          });
        }
      }
      return out.sort((a, b) => b.at - a.at);
    };

    const incomingAbs = (id: unknown) => {
      const [passId, name, ...extra] = String(id ?? '').split('/');
      if (!passId || !name || extra.length || !/^[a-f0-9]+$/.test(passId) || cleanName(name) !== name) throw new HttpError(400, 'Invalid item');
      return { passId, name, abs: path.join(config.incomingDir, passId, name) };
    };

    api.get('/api/incoming', async () => ({ items: await incomingFiles() }));

    api.post<{ Body: { ids?: string[] } }>('/api/incoming/approve', async (req) => {
      const ids = req.body?.ids;
      if (!Array.isArray(ids) || ids.length === 0 || ids.length > 200) throw new HttpError(400, 'Nothing selected');
      const approved: string[] = [];
      const failed: { id: string; error: string }[] = [];
      for (const id of ids) {
        try {
          const { passId, name, abs } = incomingAbs(id);
          const pass = store.data.passes.find((p) => p.id === passId);
          if (!pass) throw new HttpError(404, 'The upload link for this file is gone, so it can only be rejected');
          const dest = await resolveSafe(root, pass.path);
          if (!dest.stat?.isDirectory()) throw new HttpError(404, 'The destination folder is gone');
          const finalName = await uniqueName(dest.abs, name);
          await moveAcross(abs, path.join(dest.abs, finalName));
          const sent = pass.uploads?.find((u) => u.state === 'waiting' && u.stored === name);
          if (sent) Object.assign(sent, { state: 'approved', stored: finalName });
          store.log('approve', pass.path ? `${pass.path}/${finalName}` : finalName);
          approved.push(String(id));
        } catch (err) {
          failed.push({ id: String(id), error: err instanceof HttpError ? err.message : 'Could not approve this' });
        }
      }
      await store.save();
      changed();
      return { approved, failed };
    });

    api.post<{ Body: { ids?: string[] } }>('/api/incoming/reject', async (req) => {
      const ids = req.body?.ids;
      if (!Array.isArray(ids) || ids.length === 0 || ids.length > 200) throw new HttpError(400, 'Nothing selected');
      for (const id of ids) {
        const { passId, name, abs } = incomingAbs(id);
        await fs.promises.rm(abs, { force: true });
        const pass = store.data.passes.find((p) => p.id === passId);
        if (pass?.uploads) pass.uploads = pass.uploads.filter((u) => !(u.state === 'waiting' && u.stored === name));
        store.log('reject', name);
      }
      await store.save();
      return { ok: true };
    });

    interface UploadRequest {
      dir?: unknown;
      folder?: unknown;
      name?: unknown;
      size?: unknown;
      conflict?: unknown;
      /** Name of the existing photo this upload matches (same name, any picture type). */
      mergeInto?: unknown;
      /** Copy that photo's details onto the new file. */
      inherit?: unknown;
    }

    async function startUpload(body: UploadRequest) {
      // `folder` is where inside `dir` the file belongs, so a dropped folder keeps its shape (A/B/C lands in dir/A/B).
      const base = await resolveSafe(root, body.dir);
      if (!base.stat?.isDirectory()) throw new HttpError(404, 'Folder not found');
      const inside = cleanSegments(body.folder);
      if (!inside) throw new HttpError(400, 'Invalid folder');
      const dir = inside.length ? await resolveSafe(root, [...base.segments, ...inside].join('/')) : base;
      const conflict = (body.conflict ?? 'rename') as Conflict;
      if (!['rename', 'replace', 'skip', 'merge'].includes(conflict)) throw new HttpError(400, 'Invalid choice');
      const mergeInto = typeof body.mergeInto === 'string' && body.mergeInto ? body.mergeInto : undefined;
      if (conflict === 'merge' && !mergeInto) throw new HttpError(400, 'Choose the photo to merge into');
      if (mergeInto) {
        const uploadName = cleanName(body.name);
        if (!uploadName || mergeInto !== cleanName(mergeInto)) throw new HttpError(400, 'Invalid name');
        checkPhotoMatch(uploadName, mergeInto);
      }
      return uploads.init(
        {
          owner: mine(),
          kind: 'admin',
          dirAbs: dir.abs,
          createDir: inside.length > 0 && !dir.stat,
          maxFileBytes: config.maxAdminFileBytes,
          conflict,
          mergeInto,
          inherit: body.inherit === true,
          ...photoMergeHooks({ dirAbs: dir.abs, dirSegments: dir.segments, library, metadata: currentTenant().metadata }),
          onReplace: async (existingAbs, name) => {
            const rel = [...dir.segments, name].join('/');
            await library.archiveVersion(rel, existingAbs);
            store.log('replace', rel);
            await store.save();
          },
        },
        body.name,
        body.size,
      );
    }

    api.post<{ Body: UploadRequest }>('/api/uploads', async (req) => ({ ...(await startUpload(req.body ?? {})), chunkSize: config.chunkSize }));

    /**
     * Many small files in one request, so a big drop does not pay the per-file round trips. The body is a 4-byte length, a JSON list
     * of the files, then their bytes back to back. Every file still goes through the normal upload checks and gets its own result.
     */
    api.post('/api/uploads/batch', { bodyLimit: CHUNK_BODY_LIMIT }, async (req) => {
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of req.body as Readable) {
        total += (chunk as Buffer).length;
        if (total > CHUNK_BODY_LIMIT) throw new HttpError(413, 'Batch too large');
        chunks.push(chunk as Buffer);
      }
      const body = Buffer.concat(chunks);
      const headLen = body.length >= 4 ? body.readUInt32BE(0) : 0;
      let manifest: { dir?: unknown; files?: (UploadRequest & { size?: number })[] };
      try {
        manifest = JSON.parse(body.subarray(4, 4 + headLen).toString('utf8'));
      } catch {
        throw new HttpError(400, 'Invalid batch');
      }
      const files = manifest.files;
      if (!Array.isArray(files) || files.length === 0 || files.length > MAX_BATCH_FILES) throw new HttpError(400, 'Invalid batch');
      let offset = 4 + headLen;
      const sizes = files.map((f) => (Number.isInteger(f?.size) && f.size! >= 0 ? f.size! : -1));
      if (sizes.some((s) => s < 0) || offset + sizes.reduce((a, b) => a + b, 0) !== body.length) throw new HttpError(400, 'Invalid batch');

      const results: ({ name: string; replaced: boolean; skipped: boolean; merged?: boolean; inherited?: boolean } | { error: string })[] = [];
      for (const [i, f] of files.entries()) {
        const data = body.subarray(offset, offset + sizes[i]!);
        offset += sizes[i]!;
        let id: string | undefined;
        try {
          id = (await startUpload({ dir: manifest.dir, folder: f.folder, name: f.name, size: sizes[i], conflict: f.conflict, mergeInto: f.mergeInto, inherit: f.inherit })).id;
          if (data.length > 0) await uploads.append(id, mine(), 0, Readable.from([data]));
          const out = await uploads.complete(id, mine());
          if (!out.skipped && !out.merged) store.log('upload', out.name);
          results.push(out);
        } catch (err) {
          if (id) await uploads.abort(id, mine()).catch(() => {});
          results.push({ error: err instanceof HttpError ? err.message : 'Upload failed' });
        }
      }
      changed();
      return { results };
    });

    api.get<{ Params: { id: string } }>('/api/uploads/:id', async (req) => uploads.status(req.params.id, mine()));

    api.put<{ Params: { id: string }; Querystring: { offset?: string } }>('/api/uploads/:id', { bodyLimit: CHUNK_BODY_LIMIT }, async (req) => {
      const offset = Number(req.query.offset);
      if (!Number.isInteger(offset) || offset < 0) throw new HttpError(400, 'Invalid offset');
      return uploads.append(req.params.id, mine(), offset, req.body as Readable);
    });

    api.post<{ Params: { id: string } }>('/api/uploads/:id/complete', async (req) => {
      const out = await uploads.complete(req.params.id, mine());
      if (!out.skipped && !out.merged) store.log('upload', out.name);
      changed();
      return out;
    });

    api.delete<{ Params: { id: string } }>('/api/uploads/:id', async (req) => {
      await uploads.abort(req.params.id, mine());
      return { ok: true };
    });
  });
}
