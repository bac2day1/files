import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { docToDocx } from '../src/docx.js';
import { totp } from '../src/totp.js';

const ADMIN = 'files.test';
const CONTENT = 'view.test';

let app: FastifyInstance;
let dataDir: string;
let setupKey = '';
let cookie = '';

async function start(overrides: Record<string, unknown> = {}) {
  const config = loadConfig(
    { ADMIN_ORIGIN: `https://${ADMIN}`, CONTENT_ORIGIN: `https://${CONTENT}`, DATA_DIR: dataDir },
    { minFreeBytes: 0, geoLookup: false, ...overrides },
  );
  app = await buildApp(config, {
    log: (m) => {
      const hit = /setup key: (\S+)/.exec(m);
      if (hit) setupKey = hit[1]!;
    },
  });
}

const admin = (method: string, url: string, body?: unknown, extra: Record<string, string> = {}) =>
  app.inject({
    method: method as 'GET',
    url,
    headers: { host: ADMIN, origin: `https://${ADMIN}`, ...(cookie ? { cookie } : {}), ...extra },
    payload: body === undefined ? undefined : (body as object),
  });

const content = (url: string, headers: Record<string, string> = {}) =>
  app.inject({ method: 'GET', url, headers: { host: CONTENT, ...headers } });

async function enroll(): Promise<string> {
  const begin = await admin('POST', '/api/setup/begin', { setupKey });
  expect(begin.statusCode).toBe(200);
  const { secret } = begin.json();
  const confirm = await admin('POST', '/api/setup/confirm', { setupKey, code: totp(secret) });
  expect(confirm.statusCode).toBe(200);
  cookie = String(confirm.headers['set-cookie']).split(';')[0]!;
  return secret;
}

async function uploadAdmin(dir: string, name: string, data: Buffer) {
  const init = (await admin('POST', '/api/uploads', { dir, name, size: data.length })).json();
  const half = Math.ceil(data.length / 2);
  for (const [offset, part] of [[0, data.subarray(0, half)], [half, data.subarray(half)]] as const) {
    if (part.length === 0) continue;
    const res = await app.inject({
      method: 'PUT',
      url: `/api/uploads/${init.id}?offset=${offset}`,
      headers: { host: ADMIN, origin: `https://${ADMIN}`, cookie, 'content-type': 'application/octet-stream' },
      payload: part,
    });
    expect(res.statusCode).toBe(200);
  }
  const done = await admin('POST', `/api/uploads/${init.id}/complete`);
  expect(done.statusCode).toBe(200);
  return done.json().name as string;
}

beforeEach(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swh-'));
  cookie = '';
  await start();
});

afterEach(async () => {
  await app.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('admin access', () => {
  it('locks everything until the authenticator is enrolled and used', async () => {
    expect((await admin('GET', '/api/session')).json().state).toBe('needs-setup');
    expect((await admin('POST', '/api/setup/begin', { setupKey: 'wrong' })).statusCode).toBe(403);
    const secret = await enroll();
    expect((await admin('GET', '/api/session')).json().state).toBe('logged-in');
    expect((await admin('GET', '/api/files')).statusCode).toBe(200);

    cookie = '';
    expect((await admin('GET', '/api/files')).statusCode).toBe(401);
    // The code used during setup cannot be replayed.
    expect((await admin('POST', '/api/login', { code: totp(secret) })).statusCode).toBe(401);
  });

  it('rate limits wrong codes, pausing and then backing off', async () => {
    await enroll();
    cookie = '';
    expect((await admin('POST', '/api/login', { code: '000000' })).json().error).toBe('That code did not work.');
    expect((await admin('POST', '/api/login', { code: '000000' })).json().error).toContain('1 more wrong code,');
    const third = await admin('POST', '/api/login', { code: '000000' });
    expect(third.statusCode).toBe(401);
    expect(third.json().error).toContain('paused');
    const blocked = await admin('POST', '/api/login', { code: '000000' });
    expect(blocked.statusCode).toBe(429);
    expect((await admin('GET', '/api/session')).json().codes.mode).toBe('paused');
  });

  it('only answers on its own hostname and rejects cross-site writes', async () => {
    await enroll();
    expect((await admin('GET', '/api/files', undefined, { host: 'evil.test' })).statusCode).toBe(404);
    expect((await admin('POST', '/api/folders', { name: 'x' }, { origin: 'https://evil.test' })).statusCode).toBe(403);
    expect((await content('/api/files')).statusCode).toBe(404);
  });

  it('backup codes work once', async () => {
    const begin = (await admin('POST', '/api/setup/begin', { setupKey })).json();
    const confirm = await admin('POST', '/api/setup/confirm', { setupKey, code: totp(begin.secret) });
    const [code] = confirm.json().backupCodes as string[];
    cookie = '';
    expect((await admin('POST', '/api/login', { code: code!.toLowerCase() })).statusCode).toBe(200);
    expect((await admin('POST', '/api/login', { code })).statusCode).toBe(401);
  });
});

describe('sharing', () => {
  it('uploads in chunks, shares a folder, renders files and streams ranges', async () => {
    await enroll();
    await admin('POST', '/api/folders', { path: '', name: 'Trip' });
    const video = Buffer.from('0123456789'.repeat(100));
    await uploadAdmin('Trip', 'clip.mp4', video);
    await uploadAdmin('Trip', 'notes.txt', Buffer.from('hello world'));
    await uploadAdmin('Trip', 'page.html', Buffer.from('<h1>hi</h1><script>1</script>'));
    expect((await admin('POST', '/api/uploads', { dir: 'Trip', name: 'bad.exe', size: 1 })).statusCode).toBe(415);

    const share = (await admin('POST', '/api/shares', { path: 'Trip', expiresInSeconds: null })).json();
    const base = new URL(share.url).pathname;

    const listing = await content(base);
    expect(listing.statusCode).toBe(200);
    expect(listing.body).toContain('clip.mp4');
    expect(listing.headers['set-cookie']).toBeUndefined();
    expect(listing.headers['referrer-policy']).toBe('no-referrer');

    const txt = await content(`${base}notes.txt`);
    expect(txt.body).toBe('hello world');
    expect(txt.headers['content-type']).toContain('text/plain');

    const html = await content(`${base}page.html`);
    expect(html.headers['content-type']).toContain('text/html');
    expect(html.body).toContain('<script>');

    const player = await content(`${base}clip.mp4`);
    expect(player.headers['content-type']).toContain('text/html');
    expect(player.body).toContain('clip.mp4?raw=1');

    const ranged = await content(`${base}clip.mp4?raw=1`, { range: 'bytes=10-19' });
    expect(ranged.statusCode).toBe(206);
    expect(ranged.headers['content-range']).toBe(`bytes 10-19/${video.length}`);
    expect(ranged.body).toBe('0123456789');

    expect((await content(`${base}..%2F..%2Fdb.json`)).statusCode).toBe(404);
    expect((await content(`/s/not-a-real-token/`)).statusCode).toBe(404);
  });

  it.each([
    ['backup.ZIP', 'application/zip'],
    ['backup.rar', 'application/vnd.rar'],
  ])('uploads %s from the dashboard and shares it as a download', async (name, mime) => {
    await enroll();
    const data = Buffer.from([0, 1, 0xff, 0xfe]);
    expect(await uploadAdmin('', name, data)).toBe(name);
    const share = await admin('POST', '/api/shares', { path: name, expiresInSeconds: null });
    expect(share.statusCode).toBe(200);
    const download = await content(new URL(share.json().url).pathname);
    expect(download.statusCode).toBe(200);
    expect(download.headers['content-type']).toBe(mime);
    expect(download.headers['content-disposition']).toMatch(/^attachment;/);
    expect(download.rawPayload).toEqual(data);
  });

  it('serves index.html for a folder and supports single-file links', async () => {
    await enroll();
    await admin('POST', '/api/folders', { path: '', name: 'Site' });
    await uploadAdmin('Site', 'index.html', Buffer.from('<p>home</p>'));
    await uploadAdmin('Site', 'a.txt', Buffer.from('A'));
    const folder = new URL((await admin('POST', '/api/shares', { path: 'Site', expiresInSeconds: null })).json().url).pathname;
    expect((await content(folder)).body).toBe('<p>home</p>');
    expect((await content(`${folder}?list`)).body).toContain('a.txt');

    const file = new URL((await admin('POST', '/api/shares', { path: 'Site/a.txt', expiresInSeconds: null })).json().url).pathname;
    expect(file.endsWith('/a.txt')).toBe(true);
    expect((await content(file)).body).toBe('A');
  });

  it('stops working when revoked or expired', async () => {
    await enroll();
    await admin('POST', '/api/folders', { path: '', name: 'Temp' });
    const url = new URL((await admin('POST', '/api/shares', { path: 'Temp', expiresInSeconds: 3600 })).json().url).pathname;
    expect((await content(url)).statusCode).toBe(200);

    const links = (await admin('GET', '/api/links')).json();
    await admin('DELETE', `/api/shares/${links.shares[0].id}`);
    expect((await content(url)).statusCode).toBe(404);
  });
});

describe('file manager actions', () => {
  it('shares picked items as an informal folder, or the folder itself when everything is picked', async () => {
    await enroll();
    await admin('POST', '/api/folders', { path: '', name: 'Pics' });
    await uploadAdmin('Pics', 'a.txt', Buffer.from('A'));
    await uploadAdmin('Pics', 'b.txt', Buffer.from('B'));
    await uploadAdmin('Pics', 'c.txt', Buffer.from('C'));

    const some = (await admin('POST', '/api/shares/selection', { paths: ['Pics/a.txt', 'Pics/b.txt'], expiresInSeconds: null })).json();
    expect(some.whole).toBe(false);
    const base = new URL(some.url).pathname;
    const listing = (await content(base)).body;
    expect(listing).toContain('a.txt');
    expect(listing).toContain('b.txt');
    expect(listing).not.toContain('c.txt');
    expect((await content(`${base}a.txt`)).body).toBe('A');
    expect((await content(`${base}c.txt`)).statusCode).toBe(404);
    expect((await content(`${base}?zip=1`)).headers['content-type']).toContain('zip');

    const all = (await admin('POST', '/api/shares/selection', { paths: ['Pics/a.txt', 'Pics/b.txt', 'Pics/c.txt'], expiresInSeconds: null })).json();
    expect(all.whole).toBe(true);
    expect((await content(new URL(all.url).pathname)).body).toContain('c.txt');

    await admin('POST', '/api/folders', { path: '', name: 'Other' });
    await uploadAdmin('Other', 'z.txt', Buffer.from('Z'));
    expect((await admin('POST', '/api/shares/selection', { paths: ['Pics/a.txt', 'Other/z.txt'], expiresInSeconds: null })).statusCode).toBe(400);

    await admin('POST', '/api/rename', { path: 'Pics/a.txt', name: 'renamed.txt' });
    expect((await content(`${base}renamed.txt`)).body).toBe('A');
    await admin('POST', '/api/delete', { paths: ['Pics/renamed.txt', 'Pics/b.txt'] });
    expect((await content(base)).statusCode).toBe(404);
  });

  it('previews every file in a folder through one shared address, including the top folder', async () => {
    await enroll();
    await admin('POST', '/api/folders', { path: '', name: 'Site' });
    await uploadAdmin('Site', 'a.txt', Buffer.from('A'));
    await uploadAdmin('Site', 'b.txt', Buffer.from('B'));
    await uploadAdmin('', 'top.txt', Buffer.from('T'));
    const a = new URL((await admin('POST', '/api/preview', { path: 'Site/a.txt' })).json().url);
    const b = new URL((await admin('POST', '/api/preview', { path: 'Site/b.txt' })).json().url);
    expect(a.pathname.replace(/[^/]+$/, '')).toBe(b.pathname.replace(/[^/]+$/, ''));
    expect((await content(b.pathname)).body).toBe('B');
    expect((await content(a.pathname.replace('a.txt', 'b.txt'))).body).toBe('B');

    const top = new URL((await admin('POST', '/api/preview', { path: 'top.txt' })).json().url);
    expect((await content(top.pathname)).body).toBe('T');
    expect((await admin('GET', '/api/links')).json().shares.filter((s: { label: string }) => s.label === '__preview')).toHaveLength(2);
  });

  it('renames and moves while keeping links and stars attached', async () => {
    await enroll();
    await admin('POST', '/api/folders', { path: '', name: 'Docs' });
    await admin('POST', '/api/folders', { path: '', name: 'Archive' });
    await uploadAdmin('Docs', 'a.txt', Buffer.from('A'));
    await uploadAdmin('Docs', 'b.txt', Buffer.from('B'));
    await admin('POST', '/api/favorites', { path: 'Docs', favorite: true });
    const link = new URL((await admin('POST', '/api/shares', { path: 'Docs', expiresInSeconds: null })).json().url).pathname;

    expect((await admin('POST', '/api/rename', { path: 'Docs/a.txt', name: 'b.txt' })).statusCode).toBe(409);
    expect((await admin('POST', '/api/rename', { path: 'Docs', name: 'Papers' })).statusCode).toBe(200);
    expect((await content(`${link}b.txt`)).body).toBe('B');
    const listing = (await admin('GET', '/api/files')).json();
    expect(listing.favorites.map((f: { path: string }) => f.path)).toEqual(['Papers']);
    expect(listing.entries.find((e: { name: string }) => e.name === 'Papers').favorite).toBe(true);

    const intoSelf = (await admin('POST', '/api/move', { paths: ['Papers'], dest: 'Papers', confirmShared: true })).json();
    expect(intoSelf.failed).toHaveLength(1);
    const moved = (await admin('POST', '/api/move', { paths: ['Papers'], dest: 'Archive' })).json();
    expect(moved.moved).toEqual(['Archive/Papers']);
    expect((await content(`${link}a.txt`)).body).toBe('A');
    expect((await admin('GET', '/api/files')).json().favorites[0].path).toBe('Archive/Papers');
  });

  it('asks before moving something into an already shared folder', async () => {
    await enroll();
    await admin('POST', '/api/folders', { path: '', name: 'Public' });
    await uploadAdmin('', 'secret.txt', Buffer.from('S'));
    await admin('POST', '/api/shares', { path: 'Public', expiresInSeconds: null });
    const ask = (await admin('POST', '/api/move', { paths: ['secret.txt'], dest: 'Public' })).json();
    expect(ask.needsConfirm).toBe(true);
    expect(fs.existsSync(path.join(dataDir, 'files', 'secret.txt'))).toBe(true);
    const done = (await admin('POST', '/api/move', { paths: ['secret.txt'], dest: 'Public', confirmShared: true })).json();
    expect(done.moved).toEqual(['Public/secret.txt']);
  });

  it('downloads as an attachment, lists folders and forgets deleted favorites', async () => {
    await enroll();
    await admin('POST', '/api/folders', { path: '', name: 'Docs' });
    await uploadAdmin('Docs', 'a.txt', Buffer.from('A'));
    const dl = await admin('GET', '/api/download?path=Docs/a.txt');
    expect(dl.headers['content-disposition']).toContain('attachment');
    expect(dl.body).toBe('A');
    expect((await admin('GET', '/api/folders')).json().folders).toEqual(['Docs']);
    await admin('POST', '/api/favorites', { path: 'Docs/a.txt', favorite: true });
    await admin('DELETE', '/api/files?path=Docs/a.txt');
    expect((await admin('GET', '/api/files')).json().favorites).toEqual([]);
  });
});

describe('live updates', () => {
  it('tells an open tab when something changes, and only when signed in', async () => {
    await enroll();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as { port: number }).port;
    const open = (headers: Record<string, string>) =>
      new Promise<import('node:http').IncomingMessage>((resolve) => http.get({ host: '127.0.0.1', port, path: '/api/events', headers: { host: ADMIN, ...headers } }, resolve));

    expect((await open({})).statusCode).toBe(401);

    const stream = await open({ cookie });
    expect(stream.statusCode).toBe(200);
    expect(String(stream.headers['content-type'])).toContain('text/event-stream');
    const got = new Promise<string>((resolve) => {
      let text = '';
      stream.on('data', (c) => {
        text += String(c);
        if (text.includes('data: changed')) resolve(text);
      });
    });
    await admin('POST', '/api/folders', { path: '', name: 'Fresh' });
    expect(await got).toContain('data: changed');
    stream.destroy();
  });
});

describe('upload passes', () => {
  it('allow safe uploads only during the window and never touch admin uploads', async () => {
    await enroll();
    await admin('POST', '/api/folders', { path: '', name: 'Inbox' });
    const created = (await admin('POST', '/api/passes', { path: 'Inbox', expiresInSeconds: 3600 })).json();
    const token = new URL(created.url).pathname.split('/')[2]!;
    const pub = (method: string, url: string, body?: unknown, type = 'application/json') =>
      app.inject({ method: method as 'GET', url, headers: { host: CONTENT, 'content-type': type }, payload: body as object });

    expect((await content(`/u/${token}`)).statusCode).toBe(200);
    const pageHtml = (await content(`/u/${token}`)).body;
    const version = /\/_assets\/upload\.js\?v=([0-9a-f]{10})"/.exec(pageHtml)?.[1];
    expect(version).toBeTruthy();
    expect(pageHtml).toContain(`/_assets/style.css?v=${version}`);
    expect((await content(`/_assets/upload.js?v=${version}`)).statusCode).toBe(200);
    expect((await pub('POST', `/u/${token}/api`, { name: 'x.html', size: 3 })).statusCode).toBe(415);

    const init = (await pub('POST', `/u/${token}/api`, { name: 'hello.txt', size: 5 })).json();
    expect((await pub('PUT', `/u/${token}/api/${init.id}?offset=0`, Buffer.from('hello'), 'application/octet-stream')).statusCode).toBe(200);
    expect((await pub('POST', `/u/${token}/api/${init.id}/complete`, {})).statusCode).toBe(200);
    expect(fs.readFileSync(path.join(dataDir, 'files', 'Inbox', 'hello.txt'), 'utf8')).toBe('hello');

    // Visitors can't list the folder through the upload link.
    expect((await content(`/s/${token}/`)).statusCode).toBe(404);

    // Closing the window (past the grace period) ends all access.
    const db = JSON.parse(fs.readFileSync(path.join(dataDir, 'db.json'), 'utf8'));
    expect(db.passes).toHaveLength(1);
    await admin('DELETE', `/api/passes/${db.passes[0].id}`);
    expect((await pub('POST', `/u/${token}/api`, { name: 'again.txt', size: 1 })).statusCode).toBe(404);
  });

  it('enforces the per-file size cap', async () => {
    await app.close();
    await start({ maxPassFileBytes: 4 });
    await enroll();
    await admin('POST', '/api/folders', { path: '', name: 'Inbox' });
    const created = (await admin('POST', '/api/passes', { path: 'Inbox', expiresInSeconds: 3600 })).json();
    const token = new URL(created.url).pathname.split('/')[2]!;
    const res = await app.inject({
      method: 'POST',
      url: `/u/${token}/api`,
      headers: { host: CONTENT, 'content-type': 'application/json' },
      payload: { name: 'big.txt', size: 5 },
    });
    expect(res.statusCode).toBe(413);
  });
});

async function putFile(dir: string, name: string, data: string, conflict?: string) {
  const init = (await admin('POST', '/api/uploads', { dir, name, size: data.length, conflict })).json();
  if (!init.id) return init;
  await app.inject({
    method: 'PUT',
    url: `/api/uploads/${init.id}?offset=0`,
    headers: { host: ADMIN, origin: `https://${ADMIN}`, cookie, 'content-type': 'application/octet-stream' },
    payload: Buffer.from(data),
  });
  return (await admin('POST', `/api/uploads/${init.id}/complete`)).json();
}

describe('folder uploads', () => {
  const send = async (body: Record<string, unknown>, data = 'x') => {
    const init = await admin('POST', '/api/uploads', { size: data.length, ...body });
    if (init.statusCode !== 200) return init;
    await app.inject({
      method: 'PUT',
      url: `/api/uploads/${init.json().id}?offset=0`,
      headers: { host: ADMIN, origin: `https://${ADMIN}`, cookie, 'content-type': 'application/octet-stream' },
      payload: Buffer.from(data),
    });
    return admin('POST', `/api/uploads/${init.json().id}/complete`);
  };

  it('keeps the folder structure, and accepts xml and webp', async () => {
    await enroll();
    await admin('POST', '/api/folders', { path: '', name: 'Home' });
    expect((await send({ dir: 'Home', folder: 'A/B', name: 'C.xml' }, '<a/>')).statusCode).toBe(200);
    expect((await send({ dir: 'Home', folder: 'A/B', name: 'pic.webp' })).statusCode).toBe(200);
    expect(fs.readFileSync(path.join(dataDir, 'files', 'Home', 'A', 'B', 'C.xml'), 'utf8')).toBe('<a/>');
    const listing = (await admin('GET', '/api/files?path=Home/A/B')).json();
    expect(listing.entries.map((e: { name: string }) => e.name).sort()).toEqual(['C.xml', 'pic.webp']);
  });

  it('takes many uploads at the same time, giving clashing names a number', async () => {
    await enroll();
    await admin('POST', '/api/folders', { path: '', name: 'Home' });
    const names = ['a.txt', 'b.txt', 'c.txt', 'same.txt', 'same.txt', 'same.txt'];
    const results = await Promise.all(names.map((name, i) => send({ dir: 'Home', folder: i % 2 ? 'Sub' : '', name }, `n${i}`)));
    expect(results.map((r) => r.statusCode)).toEqual(names.map(() => 200));
    const top = (await admin('GET', '/api/files?path=Home')).json().entries.map((e: { name: string }) => e.name);
    const sub = (await admin('GET', '/api/files?path=Home/Sub')).json().entries.map((e: { name: string }) => e.name);
    expect(top.length + sub.length - 1).toBe(names.length);
  });

  it('refuses folders that escape, hidden names, bad types and missing parents without creating anything', async () => {
    await enroll();
    await admin('POST', '/api/folders', { path: '', name: 'Home' });
    expect((await send({ dir: 'Home', folder: '../x', name: 'a.txt' })).statusCode).toBe(400);
    expect((await send({ dir: 'Home', folder: '.git', name: 'a.txt' })).statusCode).toBe(400);
    expect((await send({ dir: 'Home', folder: 'Nope', name: 'a.exe' })).statusCode).toBe(415);
    expect((await send({ dir: 'Missing', folder: 'A', name: 'a.txt' })).statusCode).toBe(404);
    expect((await admin('GET', '/api/files?path=Home')).json().entries).toEqual([]);
  });

  describe('bundled uploads', () => {
    const bundle = (dir: string, files: { name: string; data: string; folder?: string; conflict?: string }[], size?: number) => {
      const head = Buffer.from(JSON.stringify({ dir, files: files.map((f) => ({ folder: f.folder ?? '', name: f.name, size: size ?? f.data.length, conflict: f.conflict ?? 'rename' })) }));
      const len = Buffer.alloc(4);
      len.writeUInt32BE(head.length);
      return app.inject({
        method: 'POST',
        url: '/api/uploads/batch',
        headers: { host: ADMIN, origin: `https://${ADMIN}`, cookie, 'content-type': 'application/octet-stream' },
        payload: Buffer.concat([len, head, ...files.map((f) => Buffer.from(f.data))]),
      });
    };

    it('saves many files, with folders and empty files, in one request', async () => {
      await enroll();
      await admin('POST', '/api/folders', { path: '', name: 'Home' });
      const res = await bundle('Home', [
        { name: 'a.txt', data: 'one' },
        { name: 'b.xml', data: '<b/>', folder: 'A/B' },
        { name: 'empty.txt', data: '' },
      ]);
      expect(res.statusCode).toBe(200);
      expect(res.json().results.map((r: { name: string }) => r.name)).toEqual(['a.txt', 'b.xml', 'empty.txt']);
      expect(fs.readFileSync(path.join(dataDir, 'files', 'Home', 'a.txt'), 'utf8')).toBe('one');
      expect(fs.readFileSync(path.join(dataDir, 'files', 'Home', 'A', 'B', 'b.xml'), 'utf8')).toBe('<b/>');
      expect(fs.statSync(path.join(dataDir, 'files', 'Home', 'empty.txt')).size).toBe(0);
    });

    it('follows the same-name choice per file, and one bad file does not sink the rest', async () => {
      await enroll();
      await admin('POST', '/api/folders', { path: '', name: 'Home' });
      await bundle('Home', [{ name: 'a.txt', data: 'old' }]);
      const res = await bundle('Home', [
        { name: 'a.txt', data: 'new', conflict: 'skip' },
        { name: 'bad.exe', data: 'x' },
        { name: 'ok.txt', data: 'fine' },
      ]);
      const [skipped, bad, ok] = res.json().results;
      expect(skipped.skipped).toBe(true);
      expect(bad.error).toBeTruthy();
      expect(ok.name).toBe('ok.txt');
      expect(fs.readFileSync(path.join(dataDir, 'files', 'Home', 'a.txt'), 'utf8')).toBe('old');
    });

    it('refuses a body whose sizes do not add up, and creates nothing', async () => {
      await enroll();
      await admin('POST', '/api/folders', { path: '', name: 'Home' });
      expect((await bundle('Home', [{ name: 'a.txt', data: 'abc' }], 5)).statusCode).toBe(400);
      expect((await admin('GET', '/api/files?path=Home')).json().entries).toEqual([]);
    });
  });
});

const pubJson = (method: string, url: string, body?: unknown, type = 'application/json') =>
  app.inject({ method: method as 'GET', url, headers: { host: CONTENT, 'content-type': type }, payload: body as object });

describe('link stats', () => {
  const PHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
  const DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
  const opened = (extra: Record<string, string> = {}) => ({ 'sec-fetch-dest': 'document', 'user-agent': PHONE, ...extra });
  const stats = async (query: string) => (await admin('GET', `/api/stats?${query}`)).json();

  it('counts each person once, ignores what is not a person opening a page, and follows the file', async () => {
    await enroll();
    await admin('POST', '/api/folders', { path: '', name: 'Trip' });
    await uploadAdmin('Trip', 'notes.txt', Buffer.from('hi'));
    const base = new URL((await admin('POST', '/api/shares', { path: 'Trip', expiresInSeconds: null })).json().url).pathname;

    const first = await content(base, opened());
    expect(String(first.headers['set-cookie'])).toMatch(/^fv=[\w-]{22}; Path=\/;.*HttpOnly; SameSite=Lax; Secure$/);
    const fv = String(first.headers['set-cookie']).split(';')[0]!;
    await content(`${base}notes.txt`, opened({ cookie: fv }));
    await content(`${base}notes.txt?download=1`, opened({ cookie: fv }));
    await content(`${base}notes.txt`, { 'sec-fetch-dest': 'image', 'user-agent': PHONE });
    await content(`${base}notes.txt`, opened({ 'user-agent': 'WhatsApp/2.23.20' }));
    await content(`${base}notes.txt`, opened({ 'sec-purpose': 'prefetch' }));
    await content(`${base}notes.txt`, opened({ 'user-agent': DESKTOP }));

    const file = await stats('path=Trip%2Fnotes.txt&range=24h&tz=0');
    expect(file.totals).toMatchObject({ visitors: 2, visits: 2, views: 2, downloads: 1 });
    expect(file.here).toBe(2);
    expect(file.devices).toEqual([{ key: 'd', count: 1 }, { key: 'p', count: 1 }]);
    expect(file.series.reduce((n: number, b: { views: number }) => n + b.views, 0)).toBe(2);

    const folder = await stats('path=Trip&range=7d');
    expect(folder.totals.views).toBe(3);
    expect(folder.items.find((i: { name: string }) => i.name === 'notes.txt')).toMatchObject({ views: 2, downloads: 1 });
    expect((await admin('GET', '/api/files?path=Trip')).json().entries[0].opens).toBe(3);

    await admin('POST', '/api/rename', { path: 'Trip/notes.txt', name: 'plan.txt' });
    expect((await stats('path=Trip%2Fplan.txt&range=24h')).totals.views).toBe(2);

    const link = (await admin('GET', '/api/links')).json().shares[0];
    expect(link.stats).toMatchObject({ views: 4, visitors: 2 });
    expect(link.stats.spark[13]).toBe(4);
    // A removed link's visits stay with the files, but the link itself has nothing left to show.
    await admin('DELETE', `/api/shares/${link.id}`);
    const after = await stats('path=Trip&range=24h');
    expect(after.totals.views).toBe(3);
    expect(after.links[0]).toMatchObject({ name: 'Removed link', kind: 'removed', views: 4 });
    expect((await admin('GET', `/api/stats?link=${link.id}`)).statusCode).toBe(404);
  });

  it('hears about video plays, QR scans and uploads through file requests', async () => {
    await enroll();
    await admin('POST', '/api/folders', { path: '', name: 'Clips' });
    await uploadAdmin('Clips', 'clip.mp4', Buffer.from('0123456789'));
    const url = (await admin('POST', '/api/shares', { path: 'Clips/clip.mp4', expiresInSeconds: null })).json().url as string;
    expect(((await admin('POST', '/api/qr', { text: url })).json().svg as string).length).toBeGreaterThan(100);
    const page = new URL(url).pathname;
    const fv = String((await content(`${page}?qr`, opened())).headers['set-cookie']).split(';')[0]!;
    const report = (body: object, at = page) =>
      app.inject({ method: 'POST', url: at, headers: { host: CONTENT, cookie: fv, 'user-agent': PHONE, 'content-type': 'text/plain' }, payload: JSON.stringify(body) });
    const id = 'ab'.repeat(8);
    expect((await report({ e: 'play', i: id, w: 0, n: 120 })).statusCode).toBe(204);
    await report({ e: 'watch', i: id, w: 90, n: 120 });
    await report({ e: 'play', i: id });
    expect((await report({ e: 'play', i: id }, '/s/not-a-token/clip.mp4')).statusCode).toBe(204);

    const clip = await stats('path=Clips%2Fclip.mp4&range=24h');
    expect(clip.totals).toMatchObject({ visitors: 1, views: 1, plays: 1, watched: 0.75 });
    expect(clip.sources).toEqual([{ key: 'qr', count: 1 }]);
    expect(clip.countries).toEqual([{ key: 'LAN', count: 1 }]);

    await admin('POST', '/api/folders', { path: '', name: 'Inbox' });
    const pass = (await admin('POST', '/api/passes', { path: 'Inbox', expiresInSeconds: 3600 })).json();
    const token = new URL(pass.url).pathname.split('/')[2]!;
    await content(`/u/${token}`, opened({ cookie: fv }));
    const init = (await pubJson('POST', `/u/${token}/api`, { name: 'hello.txt', size: 5 })).json();
    await pubJson('PUT', `/u/${token}/api/${init.id}?offset=0`, Buffer.from('hello'), 'application/octet-stream');
    await pubJson('POST', `/u/${token}/api/${init.id}/complete`, {});
    const passId = (await admin('GET', '/api/links')).json().passes[0].id;
    expect((await stats(`link=${passId}&range=24h`)).totals).toMatchObject({ views: 1, uploads: 1 });
    expect((await stats('path=Inbox&range=24h')).totals.uploads).toBe(1);
    const all = await stats('range=30d');
    expect(all.totals).toMatchObject({ views: 2, plays: 1, uploads: 1 });
  });
});

describe('trash and versions', () => {
  it('moves deletes to the trash, restores them, and never revives old links', async () => {
    await enroll();
    await admin('POST', '/api/folders', { path: '', name: 'Docs' });
    await uploadAdmin('Docs', 'a.txt', Buffer.from('A'));
    const link = new URL((await admin('POST', '/api/shares', { path: 'Docs/a.txt', expiresInSeconds: null })).json().url).pathname;
    expect((await content(link)).statusCode).toBe(200);

    expect((await admin('POST', '/api/delete', { paths: ['Docs/a.txt'] })).json().trashed).toHaveLength(1);
    expect(fs.existsSync(path.join(dataDir, 'files', 'Docs', 'a.txt'))).toBe(false);
    expect((await content(link)).statusCode).toBe(404);
    const trash = (await admin('GET', '/api/trash')).json();
    expect(trash.items.map((i: { name: string }) => i.name)).toEqual(['a.txt']);

    await uploadAdmin('Docs', 'a.txt', Buffer.from('newer'));
    const back = (await admin('POST', `/api/trash/${trash.items[0].id}/restore`)).json();
    expect(back.path).not.toBe('Docs/a.txt');
    expect(fs.readFileSync(path.join(dataDir, 'files', 'Docs', 'a.txt'), 'utf8')).toBe('newer');
    expect((await content(link)).statusCode).toBe(404);
    expect((await admin('GET', '/api/trash')).json().items).toHaveLength(0);
  });

  it('empties, purges and prunes by the chosen retention', async () => {
    await enroll();
    for (const n of ['a.txt', 'b.txt', 'c.txt']) await uploadAdmin('', n, Buffer.from(n));
    await admin('POST', '/api/delete', { paths: ['a.txt', 'b.txt', 'c.txt'] });
    const ids = (await admin('GET', '/api/trash')).json().items.map((i: { id: string }) => i.id);
    expect((await admin('DELETE', `/api/trash/${ids[0]}`)).statusCode).toBe(200);
    expect((await admin('GET', '/api/trash')).json().items).toHaveLength(2);

    const db = JSON.parse(fs.readFileSync(path.join(dataDir, 'db.json'), 'utf8'));
    expect(db.settings.trashDays).toBe(30);
    expect((await admin('PUT', '/api/settings', { trashDays: -1 })).statusCode).toBe(400);
    expect((await admin('PUT', '/api/settings', { trashDays: 7 })).statusCode).toBe(200);
    expect((await admin('GET', '/api/trash')).json().trashDays).toBe(7);

    expect((await admin('DELETE', '/api/trash')).json().removed).toBe(2);
    expect(fs.readdirSync(path.join(dataDir, 'trash'))).toEqual([]);
  });

  it('keeps earlier copies when a file is replaced, and can bring them back', async () => {
    await enroll();
    await putFile('', 'note.txt', 'one');
    const renamed = await putFile('', 'note.txt', 'two');
    expect(renamed.name).not.toBe('note.txt');
    expect((await putFile('', 'note.txt', 'skip me', 'skip')).skipped).toBe(true);
    await putFile('', 'note.txt', 'two', 'replace');
    await putFile('', 'note.txt', 'three', 'replace');

    const list = (await admin('GET', '/api/versions?path=note.txt')).json();
    expect(list.versions).toHaveLength(2);
    const bodies = await Promise.all(
      list.versions.map(async (v: { id: string }) => ({ id: v.id, body: (await admin('GET', `/api/versions/download?path=note.txt&id=${v.id}`)).body })),
    );
    expect(bodies.map((b) => b.body).sort()).toEqual(['one', 'two']);
    const one = bodies.find((b) => b.body === 'one')!;
    expect((await admin('POST', '/api/versions/restore', { path: 'note.txt', id: one.id })).statusCode).toBe(200);
    expect(fs.readFileSync(path.join(dataDir, 'files', 'note.txt'), 'utf8')).toBe('one');
    expect((await admin('GET', '/api/versions?path=note.txt')).json().versions.length).toBeGreaterThanOrEqual(2);
    expect((await admin('DELETE', `/api/versions?path=note.txt&id=${one.id}`)).statusCode).toBe(200);
  });

  it('keeps at most ten earlier copies of a non-text file', async () => {
    await enroll();
    await putFile('', 'n.pdf', 'v0');
    for (let i = 1; i <= 13; i++) await putFile('', 'n.pdf', `v${i}`, 'replace');
    const list = (await admin('GET', '/api/versions?path=n.pdf')).json();
    expect(list.versions).toHaveLength(10);
    expect(list.textual).toBe(false);
  });
});

describe('editing text files', () => {
  const save = (p: string, text: string, rev: string, force?: boolean) => admin('PUT', '/api/text', { path: p, text, rev, force });

  it('saves edits, keeps every earlier version, and refuses stale or unsuitable saves', async () => {
    await enroll();
    await uploadAdmin('', 'page.html', Buffer.from('<p>one</p>'));
    const first = (await admin('GET', '/api/text?path=page.html')).json();
    expect(first.text).toBe('<p>one</p>');

    const saved = (await save('page.html', '<p>two</p>', first.rev)).json();
    expect(saved.changed).toBe(true);
    expect(fs.readFileSync(path.join(dataDir, 'files', 'page.html'), 'utf8')).toBe('<p>two</p>');

    const stale = await save('page.html', '<p>nope</p>', first.rev);
    expect(stale.statusCode).toBe(409);
    expect((await save('page.html', '<p>forced</p>', first.rev, true)).statusCode).toBe(200);

    const same = (await save('page.html', '<p>forced</p>', (await admin('GET', '/api/text?path=page.html')).json().rev)).json();
    expect(same.changed).toBe(false);

    const list = (await admin('GET', '/api/versions?path=page.html')).json();
    expect(list.textual).toBe(true);
    expect(list.versions.map((v: { reason: string }) => v.reason)).toEqual(['edit', 'edit']);
    const oldest = list.versions.at(-1);
    expect((await admin('GET', `/api/versions/text?path=page.html&id=${oldest.id}`)).json().text).toBe('<p>one</p>');

    await uploadAdmin('', 'pic.png', Buffer.from([137, 80, 78, 71]));
    const listing = (await admin('GET', '/api/files')).json().entries as { name: string; versions?: number }[];
    expect(listing.find((e) => e.name === 'page.html')?.versions).toBe(3);
    expect(listing.find((e) => e.name === 'pic.png')?.versions).toBeUndefined();
    expect((await admin('GET', '/api/text?path=pic.png')).statusCode).toBe(415);
    expect((await save('pic.png', 'x', 'whatever', true)).statusCode).toBe(415);
    expect((await save('../escape.txt', 'x', 'r', true)).statusCode).toBeGreaterThanOrEqual(400);
    expect((await save('page.html', 'bad\u0000text', 'r', true)).statusCode).toBe(400);
  });

  it('keeps the original plus the 50 most recent versions of a text file', async () => {
    await enroll();
    await uploadAdmin('', 'log.txt', Buffer.from('v0'));
    let rev = (await admin('GET', '/api/text?path=log.txt')).json().rev as string;
    for (let i = 1; i <= 60; i++) {
      const res = await save('log.txt', `v${i}`, rev);
      expect(res.statusCode, `save ${i}: ${res.body}`).toBe(200);
      rev = res.json().rev;
    }

    const list = (await admin('GET', '/api/versions?path=log.txt')).json();
    expect(list.versions).toHaveLength(51);
    const original = list.versions.at(-1);
    expect((await admin('GET', `/api/versions/text?path=log.txt&id=${original.id}`)).json().text).toBe('v0');

    expect((await admin('POST', '/api/versions/restore', { path: 'log.txt', id: original.id })).statusCode).toBe(200);
    expect(fs.readFileSync(path.join(dataDir, 'files', 'log.txt'), 'utf8')).toBe('v0');
  });
});

describe('editing Word documents', () => {
  const text = (t: string, marks?: { type: string }[]) => ({ type: 'text', text: t, ...(marks ? { marks } : {}) });
  const para = (...c: object[]) => ({ type: 'paragraph', content: c });
  const doc = (...c: object[]) => ({ type: 'doc', content: c });
  const save = (rev: string, d: object, force?: boolean) => admin('PUT', '/api/docx', { path: 'memo.docx', doc: d, rev, force });

  it('opens, edits and saves a .docx, keeping the original as a version', async () => {
    await enroll();
    const original = await docToDocx(doc({ type: 'heading', attrs: { level: 1 }, content: [text('Trip plan')] }, para(text('Pack '), text('light', [{ type: 'bold' }]))));
    await uploadAdmin('', 'memo.docx', original);

    const opened = (await admin('GET', '/api/docx?path=memo.docx')).json();
    expect(opened.html).toContain('<h1>Trip plan</h1>');
    expect(opened.html).toContain('<strong>light</strong>');

    const next = doc(
      { type: 'heading', attrs: { level: 2 }, content: [text('Packing')] },
      { type: 'bulletList', content: [{ type: 'listItem', content: [para(text('Socks', [{ type: 'italic' }]))] }, { type: 'listItem', content: [para(text('Charger'))] }] },
      { type: 'orderedList', content: [{ type: 'listItem', content: [para(text('Leave early'))] }] },
      { type: 'table', content: [{ type: 'tableRow', content: [{ type: 'tableHeader', content: [para(text('Day'))] }, { type: 'tableCell', content: [para(text('Mon'))] }] }] },
    );
    const saved = await save(opened.rev, next);
    expect(saved.statusCode).toBe(200);
    expect(saved.json().changed).toBe(true);

    const again = (await admin('GET', '/api/docx?path=memo.docx')).json();
    expect(again.html).toContain('<h2>Packing</h2>');
    expect(again.html).toContain('<em>Socks</em>');
    expect(again.html).toMatch(/<ol>.*Leave early/s);
    expect(again.html).toContain('<table>');

    const versions = (await admin('GET', '/api/versions?path=memo.docx')).json();
    expect(versions.versions.map((v: { reason: string }) => v.reason)).toEqual(['edit']);
    const kept = await admin('GET', `/api/versions/download?path=memo.docx&id=${versions.versions[0].id}`);
    expect(Buffer.from(kept.rawPayload).equals(original)).toBe(true);

    expect((await save(opened.rev, next)).statusCode).toBe(409);
    expect((await admin('GET', '/api/docx?path=page.html')).statusCode).toBeGreaterThanOrEqual(400);
  });

  it('refuses files that are not Word documents and finds words inside them', async () => {
    await enroll();
    await uploadAdmin('', 'notes.txt', Buffer.from('plain'));
    expect((await admin('GET', '/api/docx?path=notes.txt')).statusCode).toBe(415);
    await uploadAdmin('', 'broken.docx', Buffer.from('not really a zip'));
    expect((await admin('GET', '/api/docx?path=broken.docx')).statusCode).toBe(422);

    await uploadAdmin('', 'budget.docx', await docToDocx(doc(para(text('Quarterly zanzibar forecast')))));
    const found = (await admin('GET', '/api/search?q=zanzibar')).json();
    expect(found.hits.map((h: { name: string }) => h.name)).toContain('budget.docx');
  });
});

describe('looking inside and getting things out', () => {
  it('previews text and folders, serves only safe pictures, and zips selections', async () => {
    await enroll();
    await admin('POST', '/api/folders', { path: '', name: 'Docs' });
    await uploadAdmin('Docs', 'a.txt', Buffer.from('hello there world'));
    await uploadAdmin('Docs', 'pic.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'));
    await uploadAdmin('Docs', 'pic.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const text = (await admin('GET', '/api/peek?path=Docs/a.txt')).json();
    expect(text.kind).toBe('text');
    expect(text.text).toBe('hello there world');
    const folder = (await admin('GET', '/api/peek?path=Docs')).json();
    expect(JSON.stringify(folder)).toContain('a.txt');
    expect((await admin('GET', '/api/peek?path=../x')).statusCode).toBeGreaterThanOrEqual(400);

    const png = await admin('GET', '/api/image?path=Docs/pic.png');
    expect(png.statusCode).toBe(200);
    expect(String(png.headers['content-security-policy'])).toContain('sandbox');
    const svg = await admin('GET', '/api/image?path=Docs/pic.svg');
    expect(svg.statusCode).toBe(200);
    expect(String(svg.headers['content-type'])).toContain('image/svg+xml');
    expect(String(svg.headers['content-security-policy'])).toContain('sandbox');
    expect(String(svg.headers['content-security-policy'])).not.toContain('script-src');
    expect(String(svg.headers['content-security-policy'])).toContain("default-src 'none'");
    expect((await admin('GET', '/api/peek?path=Docs/pic.svg')).json().kind).toBe('image');
    expect((await admin('GET', '/api/media?path=Docs/a.txt')).statusCode).toBe(404);

    const zip = await admin('GET', '/api/zip?p=Docs&p=Docs/a.txt');
    expect(zip.statusCode).toBe(200);
    expect(zip.headers['content-type']).toContain('zip');
    expect(zip.rawPayload.subarray(0, 2).toString()).toBe('PK');
    expect((await admin('GET', '/api/zip')).statusCode).toBe(400);
  });

  it('renders HTML in a locked box, converts picture formats browsers lack, and flags animation', async () => {
    await enroll();
    await uploadAdmin('', 'page.html', Buffer.from('<h1>Hi</h1><script>1</script>'));
    await uploadAdmin('', 'broken.heic', Buffer.from('not really a photo'));
    await uploadAdmin('', 'broken.pdn', Buffer.from('PDN3 nope'));
    await uploadAdmin('', 'still.gif', Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00\x3b', 'latin1'));

    const page = await admin('GET', '/api/html?path=page.html');
    expect(page.statusCode).toBe(200);
    expect(page.headers['x-frame-options']).toBeUndefined();
    const csp = String(page.headers['content-security-policy']);
    expect(csp).toContain('sandbox allow-scripts');
    expect(csp).toContain("connect-src 'none'");
    expect(csp).not.toContain('allow-same-origin');
    expect((await admin('GET', '/api/html?path=still.gif')).statusCode).toBe(404);

    expect((await admin('GET', '/api/peek?path=broken.heic')).json()).toMatchObject({ kind: 'image', converted: true, animated: false });
    expect((await admin('GET', '/api/peek?path=still.gif')).json()).toMatchObject({ kind: 'image', converted: false, animated: false });
    expect((await admin('GET', '/api/image?path=broken.heic')).statusCode).toBe(415);
    expect((await admin('GET', '/api/image?path=broken.pdn')).statusCode).toBe(415);
  });

  it('refuses a zip that is over the size limit', async () => {
    await app.close();
    await start({ maxZipBytes: 4 });
    await enroll();
    await uploadAdmin('', 'big.txt', Buffer.from('too large'));
    expect((await admin('GET', '/api/zip?p=big.txt')).statusCode).toBe(413);
  });

  it('zips a shared folder for visitors and makes QR codes only for its own links', async () => {
    await enroll();
    await admin('POST', '/api/folders', { path: '', name: 'Pub' });
    await uploadAdmin('Pub', 'a.txt', Buffer.from('A'));
    const url = (await admin('POST', '/api/shares', { path: 'Pub', expiresInSeconds: null })).json().url as string;
    const zip = await content(`${new URL(url).pathname}?zip=1`);
    expect(zip.statusCode).toBe(200);
    expect(zip.rawPayload.subarray(0, 2).toString()).toBe('PK');
    expect((await content(new URL(url).pathname)).body).toContain('?zip=1');

    const qr = (await admin('POST', '/api/qr', { text: url })).json();
    expect(qr.svg).toContain('<svg');
    expect(qr.png).toMatch(/^data:image\/png/);
    expect((await admin('POST', '/api/qr', { text: 'https://evil.example/x' })).statusCode).toBe(400);
    const inv = (await admin('POST', '/api/users', { name: 'Qr' })).json().inviteUrl as string;
    expect((await admin('POST', '/api/qr', { text: inv })).json().svg).toContain('<svg');
  });
});

describe('upload link options', () => {
  it('shows and accepts both archive formats on an archives-only upload link', async () => {
    await enroll();
    await admin('POST', '/api/folders', { path: '', name: 'Inbox' });
    const pass = await admin('POST', '/api/passes', { path: 'Inbox', expiresInSeconds: 3600, allowedTypes: ['zip', 'rar'] });
    expect(pass.statusCode).toBe(200);
    const url = new URL(pass.json().url).pathname;
    const page = await content(url);
    expect(page.body).toContain('Archives');
    expect(page.body).toContain('accept=".zip,.rar"');
    expect((await pubJson('POST', `${url}/api`, { name: 'photo.png', size: 1 })).statusCode).toBe(415);

    const data = Buffer.from([0, 1, 0xff, 0xfe]);
    for (const name of ['backup.zip', 'backup.RAR']) {
      const init = await pubJson('POST', `${url}/api`, { name, size: data.length });
      expect(init.statusCode).toBe(200);
      const upload = `${url}/api/${init.json().id}`;
      expect((await pubJson('PUT', `${upload}?offset=0`, data, 'application/octet-stream')).statusCode).toBe(200);
      expect((await pubJson('POST', `${upload}/complete`, {})).statusCode).toBe(200);
      expect(fs.readFileSync(path.join(dataDir, 'files', 'Inbox', name))).toEqual(data);
    }
  });

  it('limits file types, shows a message, and holds files for approval', async () => {
    await enroll();
    await admin('POST', '/api/folders', { path: '', name: 'Inbox' });
    expect((await admin('POST', '/api/passes', { path: 'Inbox', expiresInSeconds: 3600, allowedTypes: ['html'] })).statusCode).toBe(400);
    const made = (await admin('POST', '/api/passes', {
      path: 'Inbox',
      expiresInSeconds: 3600,
      allowedTypes: ['png'],
      message: 'Send me your photos',
      approval: true,
    })).json();
    const token = new URL(made.url).pathname.split('/')[2]!;
    const page = await content(`/u/${token}`);
    expect(page.body).toContain('Send me your photos');
    expect((await pubJson('POST', `/u/${token}/api`, { name: 'a.txt', size: 1 })).statusCode).toBe(415);
    expect((await pubJson('POST', `/u/${token}/api`, { name: 'backup.zip', size: 1 })).statusCode).toBe(415);

    const init = (await pubJson('POST', `/u/${token}/api`, { name: 'a.png', size: 3 })).json();
    await pubJson('PUT', `/u/${token}/api/${init.id}?offset=0`, Buffer.from('png'), 'application/octet-stream');
    expect((await pubJson('POST', `/u/${token}/api/${init.id}/complete`, {})).statusCode).toBe(200);
    expect(fs.existsSync(path.join(dataDir, 'files', 'Inbox', 'a.png'))).toBe(false);

    const waiting = (await admin('GET', '/api/incoming')).json().items;
    expect(waiting).toHaveLength(1);
    expect(waiting[0].canApprove).toBe(true);
    const ok = (await admin('POST', '/api/incoming/approve', { ids: [waiting[0].id] })).json();
    expect(ok.approved).toHaveLength(1);
    expect(fs.readFileSync(path.join(dataDir, 'files', 'Inbox', 'a.png'), 'utf8')).toBe('png');
    expect((await admin('GET', '/api/incoming')).json().items).toHaveLength(0);
    expect((await admin('POST', '/api/incoming/approve', { ids: ['../../x'] })).json().failed).toHaveLength(1);
  });

  it('lets the owner reject held files', async () => {
    await enroll();
    await admin('POST', '/api/folders', { path: '', name: 'Inbox' });
    const made = (await admin('POST', '/api/passes', { path: 'Inbox', expiresInSeconds: 3600, approval: true })).json();
    const token = new URL(made.url).pathname.split('/')[2]!;
    const init = (await pubJson('POST', `/u/${token}/api`, { name: 'b.txt', size: 1 })).json();
    await pubJson('PUT', `/u/${token}/api/${init.id}?offset=0`, Buffer.from('b'), 'application/octet-stream');
    await pubJson('POST', `/u/${token}/api/${init.id}/complete`, {});
    const id = (await admin('GET', '/api/incoming')).json().items[0].id;
    expect((await admin('POST', '/api/incoming/reject', { ids: [id] })).statusCode).toBe(200);
    expect((await admin('GET', '/api/incoming')).json().items).toHaveLength(0);
    expect(fs.readdirSync(path.join(dataDir, 'files', 'Inbox'))).toEqual([]);
  });

  describe('visitor upload list', () => {
    const A = 'a'.repeat(32);
    const B = 'b'.repeat(32);
    const send = async (token: string, guest: string, name: string, data: string) => {
      const headers = { host: CONTENT, 'x-guest': guest };
      const init = (await app.inject({ method: 'POST', url: `/u/${token}/api`, headers: { ...headers, 'content-type': 'application/json' }, payload: { name, size: data.length } })).json();
      await app.inject({ method: 'PUT', url: `/u/${token}/api/${init.id}?offset=0`, headers: { ...headers, 'content-type': 'application/octet-stream' }, payload: Buffer.from(data) });
      await app.inject({ method: 'POST', url: `/u/${token}/api/${init.id}/complete`, headers: { ...headers, 'content-type': 'application/json' }, payload: {} });
    };
    const mine = async (token: string, guest?: string) =>
      (await app.inject({ method: 'GET', url: `/u/${token}/api/mine`, headers: { host: CONTENT, ...(guest ? { 'x-guest': guest } : {}) } })).json().items as { id: string; name: string; size: number; state: string }[];

    it('shows each visitor their own files, renames clashes quietly and lets them replace or delete', async () => {
      await enroll();
      await admin('POST', '/api/folders', { path: '', name: 'Inbox' });
      await uploadAdmin('Inbox', 'doc.txt', Buffer.from('owner'));
      const made = (await admin('POST', '/api/passes', { path: 'Inbox', expiresInSeconds: 3600 })).json();
      const token = new URL(made.url).pathname.split('/')[2]!;

      await send(token, A, 'doc.txt', 'mine');
      await send(token, B, 'other.txt', 'theirs');
      const list = await mine(token, A);
      expect(list.map((i) => [i.name, i.size, i.state])).toEqual([['doc.txt', 4, 'live']]);
      expect(fs.readFileSync(path.join(dataDir, 'files', 'Inbox', 'doc.txt'), 'utf8')).toBe('owner');
      expect(fs.readdirSync(path.join(dataDir, 'files', 'Inbox')).sort()).toEqual(['doc (1).txt', 'doc.txt', 'other.txt']);
      expect(await mine(token)).toEqual([]);

      await send(token, A, 'doc.txt', 'newer!');
      expect(fs.readdirSync(path.join(dataDir, 'files', 'Inbox')).sort()).toEqual(['doc (1).txt', 'doc.txt', 'other.txt']);
      expect(fs.readFileSync(path.join(dataDir, 'files', 'Inbox', 'doc (1).txt'), 'utf8')).toBe('newer!');
      expect((await mine(token, A)).map((i) => i.size)).toEqual([6]);

      const del = (guest: string, id: string) => app.inject({ method: 'DELETE', url: `/u/${token}/api/mine/${id}`, headers: { host: CONTENT, 'x-guest': guest } });
      const id = (await mine(token, A))[0]!.id;
      expect((await del(B, id)).statusCode).toBe(404);
      expect((await del(A, id)).statusCode).toBe(200);
      expect(await mine(token, A)).toEqual([]);
      expect(fs.existsSync(path.join(dataDir, 'files', 'Inbox', 'doc (1).txt'))).toBe(false);
      expect(fs.existsSync(path.join(dataDir, 'files', 'Inbox', 'doc.txt'))).toBe(true);
    });

    it('lets visitors withdraw held files but not ones the owner has accepted', async () => {
      await enroll();
      await admin('POST', '/api/folders', { path: '', name: 'Inbox' });
      const made = (await admin('POST', '/api/passes', { path: 'Inbox', expiresInSeconds: 3600, approval: true })).json();
      const token = new URL(made.url).pathname.split('/')[2]!;
      await send(token, A, 'one.txt', '1');
      await send(token, A, 'two.txt', '2');
      expect((await mine(token, A)).map((i) => i.state)).toEqual(['waiting', 'waiting']);

      const items = (await admin('GET', '/api/incoming')).json().items as { id: string; name: string }[];
      await admin('POST', '/api/incoming/approve', { ids: [items.find((i) => i.name === 'one.txt')!.id] });
      const after = await mine(token, A);
      expect(after.find((i) => i.name === 'one.txt')!.state).toBe('approved');
      const del = (id: string) => app.inject({ method: 'DELETE', url: `/u/${token}/api/mine/${id}`, headers: { host: CONTENT, 'x-guest': A } });
      expect((await del(after.find((i) => i.name === 'one.txt')!.id)).statusCode).toBe(403);
      expect((await del(after.find((i) => i.name === 'two.txt')!.id)).statusCode).toBe(200);
      expect((await admin('GET', '/api/incoming')).json().items).toHaveLength(0);
      expect(fs.existsSync(path.join(dataDir, 'files', 'Inbox', 'one.txt'))).toBe(true);
    });
  });
});

describe('search', () => {
  async function seed() {
    await enroll();
    await admin('POST', '/api/folders', { path: '', name: 'Recipes' });
    await uploadAdmin('Recipes', 'soup.txt', Buffer.from('A warm bowl of tomato soup with fresh basil and garlic.'));
    await uploadAdmin('Recipes', 'cake.md', Buffer.from('Chocolate cake: mix flour, sugar and cocoa. Bake until golden.'));
    await uploadAdmin('', 'car-manual.txt', Buffer.from('How to change the tyre on your vehicle safely.'));
  }
  const find = async (q: string, extra = '') => (await admin('GET', `/api/search?q=${encodeURIComponent(q)}${extra}`)).json();

  it('finds names, words, phrases and folders, with highlighted snippets', async () => {
    await seed();
    const byWord = await find('basil');
    expect(byWord.hits.map((h: { path: string }) => h.path)).toContain('Recipes/soup.txt');
    expect(byWord.hits[0].snippet.some((s: { m: boolean }) => s.m)).toBe(true);
    expect((await find('"tomato soup"')).hits[0].path).toBe('Recipes/soup.txt');
    expect((await find('tomatto')).hits.map((h: { path: string }) => h.path)).toContain('Recipes/soup.txt');
    expect((await find('choc')).hits[0].path).toBe('Recipes/cake.md');
    expect((await find('recipes', '&type=folder')).hits[0].path).toBe('Recipes');
    expect((await find('tomato', '&path=Recipes')).hits).toHaveLength(1);
    expect((await find('basil', '&type=image')).hits).toHaveLength(0);
    expect((await admin('GET', '/api/search?q=x&type=bogus')).statusCode).toBe(400);
  });

  it('rates each result Strong, Good or Possible and lists stronger ones first', async () => {
    await seed();
    const strengthOf = async (q: string, p: string) => (await find(q)).hits.find((h: { path: string }) => h.path === p)?.strength;
    expect(await strengthOf('basil', 'Recipes/soup.txt')).toBe('strong');
    expect(await strengthOf('"tomato soup"', 'Recipes/soup.txt')).toBe('strong');
    expect(await strengthOf('recipes', 'Recipes')).toBe('strong');
    expect(await strengthOf('tomatto', 'Recipes/soup.txt')).toBe('good');
    expect(await strengthOf('choc', 'Recipes/cake.md')).toBe('good');
    expect(await strengthOf('automobile', 'car-manual.txt')).toBe('possible');
    await uploadAdmin('', 'salad.txt', Buffer.from('Fresh tomatoes and cucumber.'));
    expect(await strengthOf('tomato', 'salad.txt')).toBe('good');
    const order = (await find('tomato')).hits.map((h: { strength: string }) => h.strength);
    expect(order).toEqual([...order].sort((a, b) => ['strong', 'good', 'possible'].indexOf(a) - ['strong', 'good', 'possible'].indexOf(b)));
    expect(order).toEqual(expect.arrayContaining(['strong', 'good']));
  });

  it('flags starred files and folders in the results', async () => {
    await seed();
    await admin('POST', '/api/favorites', { path: 'Recipes/soup.txt', favorite: true });
    const hit = (await find('soup')).hits.find((h: { path: string }) => h.path === 'Recipes/soup.txt');
    expect(hit.favorite).toBe(true);
    expect((await find('choc')).hits[0].favorite).toBe(false);
  });

  it('understands everyday synonyms in smart mode but not in exact mode', async () => {
    await seed();
    const smart = await find('automobile');
    expect(smart.hits.map((h: { path: string }) => h.path)).toContain('car-manual.txt');
    expect(smart.meaningUsed).toBe(true);
    expect((await find('automobile', '&mode=exact')).hits.map((h: { path: string }) => h.path)).not.toContain('car-manual.txt');
  });

  it('notices new uploads without a restart', async () => {
    await seed();
    expect((await find('pineapple')).hits).toHaveLength(0);
    await uploadAdmin('', 'fruit.txt', Buffer.from('pineapple pizza'));
    expect((await find('pineapple')).hits[0].path).toBe('fruit.txt');
    await admin('POST', '/api/delete', { paths: ['fruit.txt'] });
    expect((await find('pineapple')).hits).toHaveLength(0);
  });
});

describe('activity and passkeys', () => {
  it('records what happened and pages through it', async () => {
    await enroll();
    await admin('POST', '/api/folders', { path: '', name: 'Docs' });
    await uploadAdmin('Docs', 'a.txt', Buffer.from('A'));
    await admin('POST', '/api/shares', { path: 'Docs/a.txt', expiresInSeconds: 3600 });
    await admin('POST', '/api/rename', { path: 'Docs/a.txt', name: 'b.txt' });
    const act = (await admin('GET', '/api/activity')).json();
    expect(act.items.map((i: { kind: string }) => i.kind)).toEqual(expect.arrayContaining(['upload', 'rename']));
    expect(act.health).toBeUndefined();

    const page1 = (await admin('GET', '/api/activity?limit=2')).json();
    expect(page1.items).toHaveLength(2);
    expect(page1.hasMore).toBe(true);
    expect(page1.items[0].at).toBeGreaterThanOrEqual(page1.items[1].at);
    const page2 = (await admin('GET', `/api/activity?limit=2&offset=2`)).json();
    expect(page2.items.every((i: { at: number; kind: string }) => !page1.items.includes(i))).toBe(true);
    const renames = (await admin('GET', '/api/activity?group=changes&q=b.txt')).json();
    expect(renames.items.map((i: { kind: string }) => i.kind)).toEqual(['rename']);
    expect((await admin('GET', '/api/activity?group=security')).json().total).toBe(0);
  });

  it('keeps passkey sign-in closed until a passkey exists and demands a signed-in owner to add one', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/session', headers: { host: ADMIN } })).json().passkeys).toBe(false);
    expect((await admin('POST', '/api/passkeys/register/options', {})).statusCode).toBe(401);
    expect((await admin('GET', '/api/passkeys')).statusCode).toBe(401);
    const login = await admin('POST', '/api/passkeys/login/options', {});
    expect(login.statusCode).toBeGreaterThanOrEqual(400);
    expect((await admin('POST', '/api/passkeys/login/verify', { cid: 'nope', response: {} })).statusCode).toBeGreaterThanOrEqual(400);

    await enroll();
    const opts = (await admin('POST', '/api/passkeys/register/options', {})).json();
    expect(opts.cid).toBeTruthy();
    expect(opts.options.authenticatorSelection.userVerification).toBe('required');
    expect((await admin('GET', '/api/passkeys')).json().passkeys).toEqual([]);
  });
});

/** A minimal software passkey (ES256, no attestation) so the real sign-up and sign-in flows can be exercised. */
function softPasskey() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const credId = crypto.randomBytes(16);
  const b64 = (b: Buffer) => b.toString('base64url');
  const rpHash = crypto.createHash('sha256').update(ADMIN).digest();
  const client = (type: string, challenge: string) => Buffer.from(JSON.stringify({ type, challenge, origin: `https://${ADMIN}` }));
  const cose = Buffer.concat([
    Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]),
    Buffer.from(jwk.x!, 'base64url'),
    Buffer.from([0x22, 0x58, 0x20]),
    Buffer.from(jwk.y!, 'base64url'),
  ]);
  let counter = 0;
  return {
    id: b64(credId),
    register(options: { challenge: string }) {
      const head = Buffer.alloc(37);
      rpHash.copy(head);
      head[32] = 0x45;
      const idLen = Buffer.alloc(2);
      idLen.writeUInt16BE(credId.length);
      const authData = Buffer.concat([head, Buffer.alloc(16), idLen, credId, cose]);
      const len = Buffer.alloc(2);
      len.writeUInt16BE(authData.length);
      const attestation = Buffer.concat([
        Buffer.from([0xa3, 0x63, ...Buffer.from('fmt'), 0x64, ...Buffer.from('none'), 0x67, ...Buffer.from('attStmt'), 0xa0, 0x68, ...Buffer.from('authData'), 0x59]),
        len,
        authData,
      ]);
      return {
        id: b64(credId),
        rawId: b64(credId),
        type: 'public-key',
        response: { clientDataJSON: b64(client('webauthn.create', options.challenge)), attestationObject: b64(attestation), transports: [] },
        clientExtensionResults: {},
      };
    },
    login(options: { challenge: string }) {
      const authData = Buffer.alloc(37);
      rpHash.copy(authData);
      authData[32] = 0x05;
      authData.writeUInt32BE(++counter, 33);
      const clientData = client('webauthn.get', options.challenge);
      const signature = crypto.sign('sha256', Buffer.concat([authData, crypto.createHash('sha256').update(clientData).digest()]), privateKey);
      return {
        id: b64(credId),
        rawId: b64(credId),
        type: 'public-key',
        response: { clientDataJSON: b64(clientData), authenticatorData: b64(authData), signature: b64(signature) },
        clientExtensionResults: {},
      };
    },
  };
}

describe('more than one person', () => {
  const cookieOf = (res: { headers: Record<string, unknown> }) => String(res.headers['set-cookie']).split(';')[0]!;
  const as = (who: string, method: string, url: string, body?: unknown) => admin(method, url, body, { cookie: who });

  async function invite(name: string) {
    const made = (await admin('POST', '/api/users', { name })).json();
    return { id: made.user.id as string, token: new URL(made.inviteUrl).searchParams.get('invite')! };
  }

  async function redeem(token: string, key = softPasskey()) {
    const opts = await admin('POST', '/api/invite/options', { token }, { cookie: '' });
    expect(opts.statusCode).toBe(200);
    const { options, cid } = opts.json();
    const done = await admin('POST', '/api/invite/verify', { token, cid, response: key.register(options) }, { cookie: '' });
    return { key, done };
  }

  async function signIn(key: ReturnType<typeof softPasskey>) {
    const asked = await admin('POST', '/api/passkeys/login/options', {}, { cookie: '' });
    if (asked.statusCode !== 200) return asked;
    const { options, cid } = asked.json();
    return admin('POST', '/api/passkeys/login/verify', { cid, response: key.login(options) }, { cookie: '' });
  }

  it('gives each person a private space and keeps owner-only tools to the owner', async () => {
    await enroll();
    await uploadAdmin('', 'mine.txt', Buffer.from('owner data'));
    const { id, token } = await invite('Sam');

    expect((await admin('GET', `/api/invite/${token}`, undefined, { cookie: '' })).json().name).toBe('Sam');
    const { done } = await redeem(token);
    expect(done.statusCode).toBe(200);
    const sam = cookieOf(done);
    expect((await admin('GET', `/api/invite/${token}`, undefined, { cookie: '' })).statusCode).toBe(404);

    expect((await as(sam, 'GET', '/api/session')).json().user).toMatchObject({ name: 'Sam', role: 'member' });
    // Every new person starts with a copy of the guide; the owner's folder is untouched.
    expect((await as(sam, 'GET', '/api/files')).json().entries.map((e: { name: string }) => e.name)).toEqual(['Files walkthrough.html']);
    await as(sam, 'POST', '/api/folders', { path: '', name: 'Photos' });
    const opts = { host: ADMIN, origin: `https://${ADMIN}`, cookie: sam, 'content-type': 'application/octet-stream' };
    const init = (await as(sam, 'POST', '/api/uploads', { dir: 'Photos', name: 'sam.txt', size: 3 })).json();
    await app.inject({ method: 'PUT', url: `/api/uploads/${init.id}?offset=0`, headers: opts, payload: Buffer.from('sam') });
    expect((await as(sam, 'POST', `/api/uploads/${init.id}/complete`)).statusCode).toBe(200);

    expect((await admin('GET', '/api/files')).json().entries.map((e: { name: string }) => e.name)).toEqual(['mine.txt']);
    expect((await as(sam, 'GET', '/api/files?path=Photos')).json().entries.map((e: { name: string }) => e.name)).toEqual(['sam.txt']);
    const found = (await as(sam, 'GET', '/api/search?q=mine')).json().hits as { path: string }[];
    expect(found.map((h) => h.path)).not.toContain('mine.txt');
    expect((await as(sam, 'GET', '/api/users')).statusCode).toBe(403);
    expect((await as(sam, 'POST', '/api/users', { name: 'Eve' })).statusCode).toBe(403);

    // The owner sees that Sam exists, but nothing that Sam stored is reachable from the owner's side.
    const list = (await admin('GET', '/api/users')).json().users;
    expect(list.map((u: { name: string }) => u.name)).toEqual(['You', 'Sam']);
    expect(list[1]).toMatchObject({ passkeys: 1, invitePending: null, disabled: false });
    expect((await admin('GET', `/api/files?path=../users/${id}/files`)).statusCode).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify((await admin('GET', '/api/activity')).json())).not.toContain('sam.txt');

    // Links work for whoever made them, and a link is never found through another person's data.
    const link = (await as(sam, 'POST', '/api/shares', { path: 'Photos/sam.txt', expiresInSeconds: 3600 })).json().url as string;
    const viaLink = await content(new URL(link).pathname);
    expect(viaLink.statusCode).toBe(200);
    expect(viaLink.body).toBe('sam');
    const mine = (await admin('POST', '/api/shares', { path: 'mine.txt', expiresInSeconds: 3600 })).json().url as string;
    expect((await content(new URL(mine).pathname)).body).toBe('owner data');
    expect((await admin('GET', '/api/links')).json().shares).toHaveLength(1);
  });

  it('keeps every request on its own person even when they overlap', async () => {
    await enroll();
    await uploadAdmin('', 'owner-only.txt', Buffer.from('o'));
    const sam = cookieOf((await redeem((await invite('Sam')).token)).done);
    const init = (await as(sam, 'POST', '/api/uploads', { dir: '', name: 'sam-only.txt', size: 1 })).json();
    await app.inject({
      method: 'PUT',
      url: `/api/uploads/${init.id}?offset=0`,
      headers: { host: ADMIN, origin: `https://${ADMIN}`, cookie: sam, 'content-type': 'application/octet-stream' },
      payload: Buffer.from('s'),
    });
    await as(sam, 'POST', `/api/uploads/${init.id}/complete`);

    const names = await Promise.all(
      Array.from({ length: 40 }, async (_, i) => {
        const who = i % 2 === 0 ? cookie : sam;
        const entries = (await as(who, 'GET', '/api/files')).json().entries as { name: string }[];
        return { even: i % 2 === 0, names: entries.map((e) => e.name) };
      }),
    );
    for (const r of names) expect(r.names).toEqual(r.even ? ['owner-only.txt'] : ['Files walkthrough.html', 'sam-only.txt']);
  });

  it('lets people sign back in, and the owner disable, re-invite and remove them', async () => {
    await enroll();
    const { id, token } = await invite('Sam');
    const { key, done } = await redeem(token);
    const sam = cookieOf(done);
    await as(sam, 'POST', '/api/folders', { path: '', name: 'Keep' });
    const link = (await as(sam, 'POST', '/api/shares', { path: 'Keep', expiresInSeconds: 3600 })).json().url as string;

    const back = await signIn(key);
    expect(back.statusCode).toBe(200);
    expect((await as(cookieOf(back), 'GET', '/api/session')).json().user.name).toBe('Sam');
    expect((await as(sam, 'DELETE', `/api/passkeys/${key.id}`)).statusCode).toBe(409);

    await admin('POST', `/api/users/${id}/disabled`, { disabled: true });
    expect((await as(sam, 'GET', '/api/files')).statusCode).toBe(401);
    expect((await signIn(key)).statusCode).toBeGreaterThanOrEqual(400);
    expect((await content(new URL(link).pathname + '/')).statusCode).toBe(404);
    await admin('POST', `/api/users/${id}/disabled`, { disabled: false });
    expect((await signIn(key)).statusCode).toBe(200);
    expect((await content(new URL(link).pathname + '/')).statusCode).toBe(200);

    // A re-invite replaces the old passkey, so a lost device stops working once the new one is set up.
    const again = (await admin('POST', `/api/users/${id}/invite`)).json();
    expect(again.replaces).toBe(true);
    expect((await signIn(key)).statusCode).toBe(200);
    const { key: fresh, done: second } = await redeem(new URL(again.inviteUrl).searchParams.get('invite')!);
    expect(second.statusCode).toBe(200);
    expect((await signIn(key)).statusCode).toBeGreaterThanOrEqual(400);
    expect((await signIn(fresh)).statusCode).toBe(200);
    expect((await as(sam, 'GET', '/api/files')).statusCode).toBe(401);

    expect((await admin('DELETE', `/api/users/${id}`)).statusCode).toBe(400);
    expect((await admin('DELETE', `/api/users/${id}?confirm=Sam`)).statusCode).toBe(200);
    expect(fs.existsSync(path.join(dataDir, 'users', id))).toBe(false);
    expect((await signIn(fresh)).statusCode).toBeGreaterThanOrEqual(400);
    expect((await admin('GET', '/api/users')).json().users).toHaveLength(1);
    expect((await admin('POST', '/api/users/owner/disabled', { disabled: true })).statusCode).toBe(404);
  });

  it('lets the owner remove a passkey, which only locks people out and signs them out', async () => {
    await enroll();
    const { id, token } = await invite('Sam');
    const { key, done } = await redeem(token);
    const sam = cookieOf(done);

    const listed = (await admin('GET', `/api/users/${id}/passkeys`)).json().passkeys;
    expect(listed).toHaveLength(1);
    expect(listed[0].id).toBe(key.id);
    expect(JSON.stringify(listed)).not.toContain('publicKey');

    expect((await admin('DELETE', `/api/users/${id}/passkeys/nope`)).statusCode).toBe(404);
    expect((await admin('GET', '/api/users/owner/passkeys')).statusCode).toBe(404);
    expect((await as(sam, 'GET', `/api/users/${id}/passkeys`)).statusCode).toBe(403);

    expect((await admin('DELETE', `/api/users/${id}/passkeys/${key.id}`)).statusCode).toBe(200);
    expect((await as(sam, 'GET', '/api/files')).statusCode).toBe(401);
    expect((await signIn(key)).statusCode).toBeGreaterThanOrEqual(400);
    expect((await admin('GET', '/api/users')).json().users.find((u: { id: string }) => u.id === id).passkeys).toBe(0);

    // Only a fresh invite gets them back in.
    const again = (await admin('POST', `/api/users/${id}/invite`)).json();
    const { key: fresh } = await redeem(new URL(again.inviteUrl).searchParams.get('invite')!);
    expect((await signIn(fresh)).statusCode).toBe(200);
  });

  it('rejects empty, duplicate or expired invites', async () => {
    await enroll();
    expect((await admin('POST', '/api/users', { name: '  ' })).statusCode).toBe(400);
    await invite('Sam');
    expect((await admin('POST', '/api/users', { name: 'sam' })).statusCode).toBe(409);
    expect((await admin('POST', '/api/users', { name: 'You' })).statusCode).toBe(409);
    expect((await admin('POST', '/api/invite/options', { token: 'nope' }, { cookie: '' })).statusCode).toBe(404);
  });
});

