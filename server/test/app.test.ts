import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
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
    { minFreeBytes: 0, ...overrides },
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

  it('rate limits wrong codes', async () => {
    await enroll();
    cookie = '';
    for (let i = 0; i < 5; i++) expect((await admin('POST', '/api/login', { code: '000000' })).statusCode).toBe(401);
    expect((await admin('POST', '/api/login', { code: '000000' })).statusCode).toBe(429);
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

describe('upload passes', () => {
  it('allow safe uploads only during the window and never touch admin uploads', async () => {
    await enroll();
    await admin('POST', '/api/folders', { path: '', name: 'Inbox' });
    const created = (await admin('POST', '/api/passes', { path: 'Inbox', expiresInSeconds: 3600 })).json();
    const token = new URL(created.url).pathname.split('/')[2]!;
    const pub = (method: string, url: string, body?: unknown, type = 'application/json') =>
      app.inject({ method: method as 'GET', url, headers: { host: CONTENT, 'content-type': type }, payload: body as object });

    expect((await content(`/u/${token}`)).statusCode).toBe(200);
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
