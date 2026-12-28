import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import fastifyCookie from '@fastify/cookie';
import { registerAdminApi } from './adminApi.js';
import { Auth } from './auth.js';
import type { Config } from './config.js';
import { registerContentRoutes } from './contentRoutes.js';
import { registerCutroom } from './cutroom.js';
import { Geo } from './geo.js';
import { HttpError, cleanSegments } from './paths.js';
import { registerPasskeys } from './passkeys.js';
import { Tenants, scoped } from './tenants.js';
import { UploadManager } from './uploads.js';
import { registerUsers } from './users.js';

const WEB_TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  ico: 'image/x-icon',
  json: 'application/json',
  webmanifest: 'application/manifest+json',
  woff2: 'font/woff2',
};

const ADMIN_CSP =
  "default-src 'self'; img-src 'self' data: https://tile.openstreetmap.org; style-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

export function redactUrl(url: string): string {
  if (/^\/(?:api\/)?cutroom(?:[/?]|$)/i.test(url)) return '/cutroom/[redacted]';
  return url.replace(/^\/(s|u)\/[^/?]+/, '/$1/[token]');
}

export async function buildApp(config: Config, opts: { logger?: boolean; log?: (msg: string) => void } = {}) {
  const tenants = new Tenants(config);
  const uploads = new UploadManager(config.tmpDir, config.minFreeBytes, config.dataDir);
  const auth = new Auth(tenants, config, opts.log ?? ((m) => console.log(m)));
  const geo = new Geo(path.join(config.dataDir, 'geo'), config.geoLookup);
  // These always point at whoever the current request belongs to.
  const store = scoped((t) => t.store);
  const library = scoped((t) => t.library);
  const search = scoped((t) => t.search);
  const here = scoped((t) => t.config);

  const app = Fastify({
    trustProxy: true,
    bodyLimit: 64 * 1024,
    logger: opts.logger
      ? { serializers: { req: (req) => ({ method: req.method, url: redactUrl(req.url ?? ''), host: req.host }) } }
      : false,
  });

  // Quick previews and long-dead sessions/passes would otherwise pile up in the database.
  const pruneExpired = () => {
    const now = Date.now();
    for (const t of tenants.all()) {
      const d = t.store.data;
      const before = d.shares.length + d.passes.length + d.sessions.length;
      d.shares = d.shares.filter((s) => !(s.label === '__preview' && s.expiresAt !== null && s.expiresAt < now));
      // An upload link with files still waiting for approval has to stay until the owner decides.
      const holdsIncoming = (id: string) => {
        try {
          return fs.readdirSync(path.join(t.config.incomingDir, id)).length > 0;
        } catch {
          return false;
        }
      };
      d.passes = d.passes.filter((p) => p.expiresAt > now - 7 * 24 * 3600 * 1000 || holdsIncoming(p.id));
      d.sessions = d.sessions.filter((s) => s.expiresAt > now);
      if (d.shares.length + d.passes.length + d.sessions.length !== before) void t.store.save();
      void t.library.pruneTrash().then(() => t.library.tidyVersions()).catch(() => {});
      t.stats.prune();
    }
  };
  pruneExpired();
  const prune = setInterval(pruneExpired, 60 * 60 * 1000);
  prune.unref();

  app.addContentTypeParser('application/octet-stream', (_req, payload, done) => done(null, payload));

  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    const status = err instanceof HttpError ? err.status : err.statusCode && err.statusCode < 500 ? err.statusCode : 500;
    if (status >= 500) req.log.error(err);
    const message = status >= 500 ? 'Something went wrong' : err instanceof HttpError ? err.message : 'Bad request';
    reply.code(status).header('Cache-Control', 'no-store').send({ error: message });
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).header('X-Content-Type-Options', 'nosniff').send());

  app.get('/healthz', async (_req, reply) => reply.header('Cache-Control', 'no-store').send('ok'));

  if (config.cutroomUploadSha256) {
    const digest = Buffer.from(config.cutroomUploadSha256, 'hex');
    app.register(async (api) => registerCutroom(api, config, digest));
  }

  app.register(async (admin) => {
    await admin.register(fastifyCookie);

    admin.addHook('onRequest', async (req, reply) => {
      if (req.headers.host?.toLowerCase() !== config.adminHost) return reply.code(404).send();
      reply.header('X-Content-Type-Options', 'nosniff');
      reply.header('Referrer-Policy', 'no-referrer');
      reply.header('X-Frame-Options', 'DENY');
      reply.header('Content-Security-Policy', ADMIN_CSP);
      if (config.cookieSecure) reply.header('Strict-Transport-Security', 'max-age=31536000');
      if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers.origin !== config.adminOrigin) {
        throw new HttpError(403, 'Bad origin');
      }
    });

    auth.register(admin);
    registerPasskeys(admin, { config, tenants, auth });
    registerUsers(admin, { config, tenants, auth });
    // Anything that changes files may change what search should find, and open tabs should hear about it.
    admin.addHook('onResponse', async (req, reply) => {
      // Upload chunks only fill a temporary file; the change is announced when the upload completes.
      if (req.routeOptions.url?.startsWith('/api/photos') && !req.routeOptions.url.endsWith('/save') && req.routeOptions.url !== '/api/photos/tags') return;
      const chunk = req.headers['content-type'] === 'application/octet-stream';
      if (req.method !== 'GET' && req.method !== 'HEAD' && reply.statusCode < 400) {
        req.tenant?.search.markDirty();
        if (!chunk) {
          req.tenant?.live.ping();
          if (/^\/api\/(files|delete|rename|move|uploads\/(batch|:id\/complete)|incoming\/approve|trash\/:id\/restore|photos\/:id\/save|versions\/restore)$/.test(req.routeOptions.url ?? '')) {
            req.tenant?.people.schedule();
          }
        }
      }
    });
    registerAdminApi(admin, { config: here, store, auth, uploads, library, search, geo, onChange: () => search.markDirty() });

    const serveWeb = async (rel: string, reply: import('fastify').FastifyReply) => {
      const segments = cleanSegments(rel) ?? [];
      let abs = path.join(config.webDir, ...segments);
      let stat = await fs.promises.stat(abs).catch(() => null);
      if (!stat?.isFile()) {
        if (segments[0] === 'assets' || segments[0] === 'api') return reply.code(404).send();
        abs = path.join(config.webDir, 'index.html');
        stat = await fs.promises.stat(abs).catch(() => null);
        if (!stat) return reply.code(503).send('Web app is not built');
      }
      const ext = abs.split('.').pop() ?? '';
      reply.header('Content-Type', WEB_TYPES[ext] ?? 'application/octet-stream');
      reply.header('Cache-Control', abs.includes(`${path.sep}assets${path.sep}`) ? 'public, max-age=31536000, immutable' : 'no-store');
      return reply.send(fs.createReadStream(abs));
    };
    admin.get('/', async (_req, reply) => serveWeb('', reply));
    admin.get<{ Params: { '*': string } }>('/*', async (req, reply) => serveWeb(req.params['*'], reply));
  });

  app.register(async (content) => {
    registerContentRoutes(content, { config: here, store, uploads, search, tenants, geo });
  });

  app.addHook('onClose', async () => {
    clearInterval(prune);
    await tenants.metadata.close();
    geo.close();
    for (const t of tenants.all()) {
      t.live.close();
      await t.people.close();
      await t.stats.close();
    }
    await tenants.detector.stop();
    uploads.close();
  });
  return app;
}
