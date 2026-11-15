import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { FailureLimiter, clientIp } from './auth.js';
import type { Config } from './config.js';
import type { Pass, PassUpload, Share, Store } from './db.js';
import { HttpError, allowedExtensions, cleanName, joinRel, mimeFor, resolveSafe } from './paths.js';
import { listingPage, messagePage, playerPage, setAssetVersion, uploadPage, type ListEntry } from './pages.js';
import { sendFile } from './sendFile.js';
import type { SearchIndex } from './search.js';
import { runAs, type Tenants } from './tenants.js';
import { planZip, sendZip } from './zip.js';
import { CHUNK_BODY_LIMIT, type UploadManager } from './uploads.js';

const PAGE_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const RAW_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox";
const ASSETS = new Map([
  ['style.css', 'text/css; charset=utf-8'],
  ['player.js', 'text/javascript; charset=utf-8'],
  ['upload.js', 'text/javascript; charset=utf-8'],
]);

function baseHeaders(reply: FastifyReply) {
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('Referrer-Policy', 'no-referrer');
  reply.header('X-Robots-Tag', 'noindex, nofollow');
}

function sendPage(reply: FastifyReply, status: number, html: string) {
  baseHeaders(reply);
  return reply
    .code(status)
    .header('Content-Type', 'text/html; charset=utf-8')
    .header('Content-Security-Policy', PAGE_CSP)
    .header('Cache-Control', 'no-store')
    .send(html);
}

export function registerContentRoutes(
  app: FastifyInstance,
  deps: { config: Config; store: Store; uploads: UploadManager; search: SearchIndex; tenants: Tenants },
) {
  const { config, store, uploads, search, tenants } = deps;
  const root = () => config.filesDir;
  const badTokens = new FailureLimiter(40, 60 * 1000);

  // Computed on the first request, because the config only resolves inside a request.
  let stamped = false;
  function stampAssets() {
    if (stamped) return;
    const hash = crypto.createHash('sha1');
    for (const file of ASSETS.keys()) hash.update(fs.readFileSync(path.join(config.assetsDir, file)));
    setAssetVersion(hash.digest('hex').slice(0, 10));
    stamped = true;
  }

  // Whoever's data holds the link's token owns it. An unknown token falls back to the owner's data, where it is simply not found.
  app.addHook('onRequest', (req, _reply, done) => {
    const token = /^\/[su]\/([^/?]+)/.exec(req.url)?.[1];
    req.tenant = (token && tenants.forToken(token)) || tenants.owner;
    runAs(req.tenant, done);
  });
  app.addHook('preValidation', (req, _reply, done) => runAs(req.tenant ?? tenants.owner, done));
  // A visitor's upload or delete shows up in the owner's open tabs.
  app.addHook('onResponse', async (req, reply) => {
    if (req.method !== 'GET' && req.method !== 'HEAD' && reply.statusCode < 400 && req.headers['content-type'] !== 'application/octet-stream') req.tenant?.live.ping();
  });
  app.addHook('onRequest', async (req, reply) => {
    if (req.headers.host?.toLowerCase() !== config.contentHost) {
      baseHeaders(reply);
      return reply.code(404).send();
    }
    stampAssets();
    // Visitors never get cookies on this host, so nothing here can touch the admin session.
    if (badTokens.blocked(clientIp(req))) {
      return sendPage(reply, 429, messagePage('Slow down', 'Too many bad links from your address. Try again in a minute.'));
    }
  });

  app.get<{ Params: { file: string } }>('/_assets/:file', async (req, reply) => {
    const mime = ASSETS.get(req.params.file);
    if (!mime) return reply.code(404).send();
    baseHeaders(reply);
    // Always revalidate, so a new player or style shows up on the next visit instead of an hour later.
    const body = await fs.promises.readFile(path.join(config.assetsDir, req.params.file));
    const etag = `"${crypto.createHash('sha1').update(body).digest('hex')}"`;
    reply.header('Cache-Control', 'no-cache').header('ETag', etag);
    if (req.headers['if-none-match'] === etag) return reply.code(304).send();
    return reply.header('Content-Type', mime).send(body);
  });

  const gone = (reply: FastifyReply, req: FastifyRequest) => {
    badTokens.fail(clientIp(req));
    return sendPage(reply, 404, messagePage('Not found', 'This link is not valid.'));
  };

  function findShare(token: string): Share | undefined {
    return store.data.shares.find((s) => s.token === token);
  }
  function findPass(token: string): Pass | undefined {
    return store.data.passes.find((p) => p.token === token);
  }

  async function handleShare(req: FastifyRequest<{ Params: { token: string; '*'?: string }; Querystring: { raw?: string; download?: string; list?: string; zip?: string } }>, reply: FastifyReply) {
    const share = findShare(req.params.token);
    if (!share) return gone(reply, req);
    if (share.expiresAt !== null && share.expiresAt <= Date.now()) {
      return sendPage(reply, 410, messagePage('Link expired', 'This link is no longer active. Ask the owner for a new one.'));
    }
    const shareRoot = await resolveSafe(root, share.path).catch(() => null);
    if (!shareRoot?.stat) return sendPage(reply, 404, messagePage('Not found', 'This item is no longer available.'));

    const urlPath = req.url.split('?')[0]!;
    const suffix = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
    const rest = req.params['*'] ?? '';
    const shareName = shareRoot.segments.at(-1) ?? 'Home';

    if (shareRoot.stat.isFile()) {
      if (rest === '') return reply.redirect(`${urlPath.replace(/\/?$/, '/')}${encodeURIComponent(shareName)}${suffix}`, 302);
      if (rest !== shareName) return sendPage(reply, 404, messagePage('Not found', 'This item is no longer available.'));
      return serveFile(req, reply, shareRoot.abs, shareRoot.stat, shareName);
    }

    const target = await resolveSafe(root, joinRel(share.path, rest)).catch(() => null);
    if (!target?.stat) return sendPage(reply, 404, messagePage('Not found', 'This item is no longer available.'));

    // A picked-items link is an informal folder: only the chosen names (and whatever is inside chosen folders) are reachable.
    const picked = share.names;
    if (picked) {
      const first = rest.split('/').filter(Boolean)[0];
      if (first !== undefined && !picked.includes(first)) return sendPage(reply, 404, messagePage('Not found', 'This item is no longer available.'));
    }
    const atTop = target.segments.length === shareRoot.segments.length;

    if (target.stat.isDirectory()) {
      if (!urlPath.endsWith('/')) return reply.redirect(`${urlPath}/${suffix}`, 302);
      if (req.query.zip !== undefined) {
        baseHeaders(reply);
        if (picked && atTop) {
          const items = [];
          for (const n of picked) {
            const t = await resolveSafe(root, joinRel(share.path, n)).catch(() => null);
            if (t?.stat) items.push({ abs: t.abs, name: n, isDir: t.stat.isDirectory() });
          }
          const label = share.label && share.label !== '__preview' ? share.label : 'Selected files';
          return sendZip(reply, `${label.replace(/[\\/:*?"<>|]/g, '_')}.zip`, await planZip(items, config.maxZipBytes));
        }
        const files = await planZip([{ abs: target.abs, name: target.segments.at(-1) ?? 'Home', isDir: true }], config.maxZipBytes);
        return sendZip(reply, `${target.segments.at(-1) ?? 'Home'}.zip`, files);
      }
      if (req.query.list === undefined && !(picked && atTop)) {
        const indexAbs = path.join(target.abs, 'index.html');
        const indexStat = await fs.promises.lstat(indexAbs).catch(() => null);
        if (indexStat?.isFile()) return serveFile(req, reply, indexAbs, indexStat, 'index.html');
      }
      const dirents = await fs.promises.readdir(target.abs, { withFileTypes: true });
      const entries: ListEntry[] = [];
      for (const d of dirents) {
        if (d.name.startsWith('.') || (!d.isDirectory() && !d.isFile())) continue;
        if (picked && atTop && !picked.includes(d.name)) continue;
        const st = await fs.promises.stat(path.join(target.abs, d.name));
        entries.push({ name: d.name, isDir: d.isDirectory(), size: st.size, mtime: st.mtimeMs });
      }
      entries.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name, undefined, { numeric: true }) : a.isDir ? -1 : 1));
      const inner = target.segments.slice(shareRoot.segments.length);
      const base = `/s/${req.params.token}/`;
      const topName = picked ? share.label || 'Selected files' : shareName;
      const crumbs = [{ name: topName, href: base }];
      inner.forEach((seg, i) => crumbs.push({ name: seg, href: base + inner.slice(0, i + 1).map(encodeURIComponent).join('/') + '/' }));
      return sendPage(reply, 200, listingPage(share.label && share.label !== '__preview' ? share.label : picked ? 'Selected files' : shareName, crumbs, entries, '?zip=1'));
    }

    return serveFile(req, reply, target.abs, target.stat, target.segments.at(-1)!);
  }

  function serveFile(
    req: FastifyRequest<{ Querystring: { raw?: string; download?: string } }>,
    reply: FastifyReply,
    abs: string,
    stat: fs.Stats,
    name: string,
  ) {
    baseHeaders(reply);
    const mime = mimeFor(name);
    const download = req.query.download !== undefined;
    if (!mime) {
      return sendFile(req, reply, abs, stat, { mime: 'application/octet-stream', download: true, fileName: name });
    }
    if (mime.startsWith('video/') && req.query.raw === undefined && !download) {
      return sendPage(reply, 200, playerPage(name));
    }
    const headers: Record<string, string> = {
      'Cache-Control': mime.startsWith('text/html') ? 'no-cache' : 'private, max-age=60',
    };
    if (mime.startsWith('text/plain') || mime.startsWith('image/')) headers['Content-Security-Policy'] = RAW_CSP;
    return sendFile(req, reply, abs, stat, { mime, download, fileName: name, headers });
  }

  app.get('/s/:token', async (req, reply) => reply.redirect(`${req.url.split('?')[0]}/`, 302));
  app.get('/s/:token/', handleShare);
  app.get('/s/:token/*', handleShare);

  // ---- Time-limited upload passes ----
  function activePass(req: FastifyRequest, token: string, continuing: boolean): Pass {
    const pass = findPass(token);
    if (!pass) {
      badTokens.fail(clientIp(req));
      throw new HttpError(404, 'This upload link is not valid.');
    }
    const limit = pass.expiresAt + (continuing ? config.passGraceMs : 0);
    if (limit <= Date.now()) throw new HttpError(410, 'This upload window has closed.');
    return pass;
  }

  app.get<{ Params: { token: string } }>('/u/:token', async (req, reply) => {
    const pass = findPass(req.params.token);
    if (!pass) return gone(reply, req);
    if (pass.expiresAt <= Date.now()) return sendPage(reply, 410, messagePage('Upload window closed', 'Ask the owner for a new upload link.'));
    const dir = await resolveSafe(root, pass.path).catch(() => null);
    if (!dir?.stat?.isDirectory()) return sendPage(reply, 404, messagePage('Not found', 'This folder is no longer available.'));
    return sendPage(
      reply,
      200,
      uploadPage({
        folderName: dir.segments.at(-1) ?? 'the folder',
        label: pass.label,
        message: pass.message,
        approval: pass.approval === true,
        base: `/u/${pass.token}`,
        chunkSize: config.chunkSize,
        maxFileBytes: config.maxPassFileBytes,
        closesAt: pass.expiresAt,
        extensions: pass.allowedTypes ?? allowedExtensions('pass'),
      }),
    );
  });

  app.register(async (api) => {
    async function ctxFor(req: FastifyRequest, token: string, continuing: boolean) {
      const pass = activePass(req, token, continuing);
      const dir = await resolveSafe(root, pass.path);
      if (!dir.stat?.isDirectory()) throw new HttpError(404, 'Folder not found');
      // Uploads that need the owner's OK wait in a private holding area instead of the shared folder.
      let dirAbs = dir.abs;
      if (pass.approval) {
        dirAbs = path.join(config.incomingDir, pass.id);
        await fs.promises.mkdir(dirAbs, { recursive: true });
      }
      return {
        owner: `pass:${pass.id}`,
        pass,
        ctx: {
          owner: `pass:${pass.id}`,
          kind: 'pass' as const,
          dirAbs,
          maxFileBytes: config.maxPassFileBytes,
          maxFolderBytes: config.maxFolderBytes,
          allowedExts: pass.allowedTypes,
        },
      };
    }

    // Visitors aren't signed in, so their browser keeps a private random id and sends it along; only its hash is stored.
    const guestOf = (req: FastifyRequest) => {
      const raw = req.headers['x-guest'];
      return typeof raw === 'string' && /^[a-f0-9]{32}$/.test(raw) ? crypto.createHash('sha256').update(raw).digest('hex') : undefined;
    };
    const incomingFor = (pass: Pass) => path.join(config.incomingDir, pass.id);
    const folderFor = async (pass: Pass) => (await resolveSafe(root, pass.path).catch(() => null))?.abs;
    const unsent = new Map<string, { guest: string; shown: string; record?: string }>();
    const MAX_RECORDS = 500;

    api.post<{ Params: { token: string }; Body: { name?: string; size?: number } }>('/u/:token/api', async (req) => {
      const { ctx, pass } = await ctxFor(req, req.params.token, false);
      const guest = guestOf(req);
      const shown = cleanName(req.body?.name);
      // Sending a file again under the same name replaces the visitor's own earlier copy; a clash with anyone else's file gets a new name.
      let own = guest && shown ? pass.uploads?.find((u) => u.guest === guest && u.state !== 'approved' && u.name.toLowerCase() === shown.toLowerCase()) : undefined;
      if (own && !(await fs.promises.lstat(path.join(ctx.dirAbs, own.stored)).then((s) => s.isFile(), () => false))) {
        pass.uploads = pass.uploads?.filter((u) => u !== own);
        own = undefined;
      }
      const replacing = own;
      const created = await uploads.init(
        replacing
          ? {
              ...ctx,
              conflict: 'replace',
              onReplace: async (abs) => {
                if (!pass.approval) await (req.tenant ?? tenants.owner).library.archiveVersion(joinRel(pass.path, replacing.stored), abs);
              },
            }
          : ctx,
        replacing ? replacing.stored : req.body?.name,
        req.body?.size,
      );
      if (guest && shown) {
        if (unsent.size > 2000) unsent.delete(unsent.keys().next().value!);
        unsent.set(created.id, { guest, shown, record: replacing?.id });
      }
      return created;
    });

    api.get<{ Params: { token: string; id: string } }>('/u/:token/api/:id', async (req) => {
      const { owner } = await ctxFor(req, req.params.token, true);
      return uploads.status(req.params.id, owner);
    });

    api.put<{ Params: { token: string; id: string }; Querystring: { offset?: string } }>('/u/:token/api/:id', { bodyLimit: CHUNK_BODY_LIMIT }, async (req) => {
      const { owner } = await ctxFor(req, req.params.token, true);
      const offset = Number(req.query.offset);
      if (!Number.isInteger(offset) || offset < 0) throw new HttpError(400, 'Invalid offset');
      return uploads.append(req.params.id, owner, offset, req.body as Readable);
    });

    api.post<{ Params: { token: string; id: string } }>('/u/:token/api/:id/complete', async (req) => {
      const { owner, pass, ctx } = await ctxFor(req, req.params.token, true);
      const out = await uploads.complete(req.params.id, owner);
      const meta = unsent.get(req.params.id);
      unsent.delete(req.params.id);
      if (meta && !out.skipped) {
        const size = (await fs.promises.stat(path.join(ctx.dirAbs, out.name)).catch(() => null))?.size ?? 0;
        const list = (pass.uploads ??= []);
        const again = meta.record ? list.find((u) => u.id === meta.record) : undefined;
        if (again) Object.assign(again, { stored: out.name, size, at: Date.now() });
        else list.push({ id: crypto.randomBytes(8).toString('hex'), guest: meta.guest, name: meta.shown, stored: out.name, size, at: Date.now(), state: pass.approval ? 'waiting' : 'live' });
        if (list.length > MAX_RECORDS) list.splice(0, list.length - MAX_RECORDS);
      }
      store.log('pass-upload', pass.approval ? `${pass.path || 'Home'} (waiting for OK)` : [pass.path, out.name].filter(Boolean).join('/'), pass.label || undefined);
      void store.save();
      if (!pass.approval) search.markDirty();
      return { name: out.name };
    });

    // What this visitor has sent through the link (only while the link is open), with a way to take a file back.
    api.get<{ Params: { token: string } }>('/u/:token/api/mine', async (req, reply) => {
      const pass = activePass(req, req.params.token, false);
      reply.header('Cache-Control', 'no-store');
      const guest = guestOf(req);
      const mine = guest ? (pass.uploads ?? []).filter((u) => u.guest === guest) : [];
      const folder = await folderFor(pass);
      const gone: PassUpload[] = [];
      const items: { id: string; name: string; size: number; at: number; state: PassUpload['state'] }[] = [];
      for (const u of mine) {
        if (u.state !== 'approved') {
          const where = u.state === 'waiting' ? incomingFor(pass) : folder;
          const here = where ? await fs.promises.lstat(path.join(where, u.stored)).then((s) => s.isFile(), () => false) : false;
          if (!here) {
            gone.push(u);
            continue;
          }
        }
        items.push({ id: u.id, name: u.name, size: u.size, at: u.at, state: u.state });
      }
      if (gone.length) {
        pass.uploads = pass.uploads?.filter((u) => !gone.includes(u));
        void store.save();
      }
      return { items: items.sort((a, b) => b.at - a.at) };
    });

    api.delete<{ Params: { token: string; rid: string } }>('/u/:token/api/mine/:rid', async (req) => {
      const pass = activePass(req, req.params.token, false);
      const guest = guestOf(req);
      const rec = guest ? pass.uploads?.find((u) => u.id === req.params.rid && u.guest === guest) : undefined;
      if (!rec) throw new HttpError(404, 'That file is not in your list');
      if (rec.state === 'approved') throw new HttpError(403, 'The owner has already accepted this file, so it can only be removed by them.');
      if (rec.state === 'waiting') await fs.promises.rm(path.join(incomingFor(pass), rec.stored), { force: true });
      else await (req.tenant ?? tenants.owner).library.trash(joinRel(pass.path, rec.stored)).catch(() => undefined);
      pass.uploads = pass.uploads?.filter((u) => u !== rec);
      await store.save();
      if (rec.state === 'live') search.markDirty();
      return { ok: true };
    });
  });
}
