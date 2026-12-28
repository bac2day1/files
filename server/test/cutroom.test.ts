import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp, redactUrl } from '../src/app.js';
import { loadConfig } from '../src/config.js';

const admin = 'files.test';
const content = 'drive.test';
const endpoint = '/api/cutroom/media';
const token = crypto.randomBytes(32).toString('base64url');
const digest = crypto.createHash('sha256').update(token).digest('hex');
const headers = { host: admin, authorization: `Bearer ${token}`, 'content-type': 'video/mp4' };
const origins = { ADMIN_ORIGIN: `https://${admin}`, CONTENT_ORIGIN: `https://${content}` };

// Synthetic ISO BMFF boxes. No real footage or external tools.
function box(type: string, ...payload: Buffer[]) {
  const bytes = Buffer.concat([Buffer.alloc(4), Buffer.from(type), ...payload]);
  bytes.writeUInt32BE(bytes.length);
  return bytes;
}
const brand = box('ftyp', Buffer.from('isom\0\0\0\0isommp42'));
const movie = box('moov', box('trak', box('mdia', box('hdlr', Buffer.alloc(8), Buffer.from('vide'), Buffer.alloc(13)))));
const mp4 = Buffer.concat([brand, box('mdat', Buffer.alloc(200_000, 7)), movie]);

let dir: string;
let staging: string;
let app: FastifyInstance;
async function start(hash = digest, minFreeBytes = 0) {
  const config = loadConfig({ ...origins, DATA_DIR: dir, CUTROOM_UPLOAD_SHA256: hash }, { geoLookup: false, minFreeBytes });
  app = await buildApp(config, { log: () => {} });
  await app.ready();
}
const upload = (payload = mp4, extra: Record<string, string> = {}) =>
  app.inject({ method: 'POST', url: endpoint, headers: { ...headers, ...extra }, payload });
const get = (url: string, range?: string) =>
  app.inject({ method: 'GET', url, headers: { host: content, ...(range ? { range } : {}) } });
const remove = (id: string) =>
  app.inject({ method: 'DELETE', url: `${endpoint}/${id}`, headers: { host: admin, authorization: headers.authorization } });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'files-staging-'));
  staging = path.join(dir, 'tmp', 'cutroom');
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app?.close();
  vi.useRealTimers();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('Cutroom staging', () => {
  it('is off by default and rejects invalid opt-in settings', async () => {
    await start('');
    expect((await upload()).statusCode).toBe(404);
    expect(fs.existsSync(staging)).toBe(false);
    expect(() => loadConfig({ ...origins, CUTROOM_UPLOAD_SHA256: 'not-a-digest' })).toThrow(/hex digest/);
    expect(() => loadConfig({ ...origins, CONTENT_ORIGIN: 'http://drive.test', CUTROOM_UPLOAD_SHA256: digest })).toThrow(/HTTPS/);
  });

  it('separates hosts, bearer access and browser sessions before accepting a body', async () => {
    await start();
    expect((await upload(mp4, { host: content })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: endpoint, headers: { host: admin } })).statusCode).toBe(401);
    expect((await upload(mp4, { authorization: `Bearer ${'x'.repeat(43)}` })).statusCode).toBe(401);
    expect((await upload(mp4, { cookie: 'sid=synthetic' })).statusCode).toBe(403);
    expect((await upload(mp4, { origin: origins.ADMIN_ORIGIN })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/files', headers })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/folders', headers })).statusCode).toBe(403);
    expect(fs.readdirSync(staging)).toEqual([]);
  });

  it('serves exactly one opaque MP4 with HEAD and ranges and revokes it by a separate ID', async () => {
    await start();
    const now = Date.now();
    const result = await upload();
    expect(result.statusCode).toBe(201);
    expect(result.headers['cache-control']).toContain('no-store');
    const { id, url, expiresAt } = result.json();
    expect(Object.keys(result.json()).sort()).toEqual(['expiresAt', 'id', 'url']);
    expect(id).toMatch(/^[\w-]+$/);
    expect(url).toMatch(/^https:\/\/drive\.test\/cutroom\/media\/[\w-]{43}\.mp4$/);
    expect(url).not.toContain(id);
    expect(new Date(expiresAt).toISOString()).toBe(expiresAt);
    expect(Date.parse(expiresAt) - now).toBeGreaterThanOrEqual(1_800_000);
    expect(Date.parse(expiresAt) - Date.now()).toBeLessThanOrEqual(1_800_000);
    const route = new URL(url).pathname;
    expect(redactUrl(`${route}?test=1`)).toBe('/cutroom/[redacted]');
    expect(redactUrl(`${endpoint}/${id}`)).toBe('/cutroom/[redacted]');
    expect(fs.readdirSync(path.join(dir, 'files'))).toEqual([]);
    expect((await app.inject({ method: 'GET', url: route, headers: { host: admin } })).statusCode).toBe(404);
    expect((await get(`/cutroom/media/${id}.mp4`)).statusCode).toBe(404);
    const head = await app.inject({ method: 'HEAD', url: route, headers: { host: content } });
    expect(head.statusCode).toBe(200);
    expect(head.headers['content-type']).toBe('video/mp4');
    expect(Number(head.headers['content-length'])).toBe(mp4.length);
    expect(head.body).toBe('');
    const full = await get(route);
    expect(full.statusCode).toBe(200);
    expect(full.headers['accept-ranges']).toBe('bytes');
    expect(full.headers['cache-control']).toContain('no-store');
    expect(full.headers.location).toBeUndefined();
    expect(full.headers['set-cookie']).toBeUndefined();
    expect(full.rawPayload.equals(mp4)).toBe(true);
    const part = await get(route, 'bytes=2-11');
    expect(part.statusCode).toBe(206);
    expect(part.headers['content-range']).toBe(`bytes 2-11/${mp4.length}`);
    expect(part.rawPayload).toEqual(mp4.subarray(2, 12));
    expect((await get(route, 'bytes=-5')).rawPayload).toEqual(mp4.subarray(-5));
    expect((await get(route, `bytes=${mp4.length}-`)).statusCode).toBe(416);
    expect((await app.inject({ method: 'DELETE', url: `${endpoint}/${id}`, headers: { host: admin } })).statusCode).toBe(401);
    expect((await remove(id)).statusCode).toBe(204);
    expect((await remove(id)).statusCode).toBe(204);
    expect((await get(route)).statusCode).toBe(404);
    expect(fs.readdirSync(staging)).toEqual([]);
  });

  it('rejects wrong media, missing or inaccurate lengths and truncated boxes without retaining partial files', async () => {
    await start();
    expect((await upload(mp4, { 'content-type': 'text/plain' })).statusCode).toBe(415);
    expect((await upload(mp4, { 'content-encoding': 'gzip' })).statusCode).toBe(415);
    expect((await app.inject({ method: 'POST', url: endpoint, headers: { ...headers, 'transfer-encoding': 'chunked' } })).statusCode).toBe(411);
    expect((await upload(mp4, { 'content-length': '300000001' })).statusCode).toBe(413);
    expect((await upload(mp4, { 'content-length': '300000000' })).statusCode).toBe(400);
    expect((await upload(mp4, { 'content-length': '8' })).statusCode).toBe(413);
    expect((await upload(Buffer.from('not a video'))).statusCode).toBe(415);
    expect((await upload(mp4.subarray(0, -1))).statusCode).toBe(415);
    expect((await upload(Buffer.concat([brand, movie]))).statusCode).toBe(415);
    expect((await upload(Buffer.concat([brand, box('mdat', Buffer.alloc(10))]))).statusCode).toBe(415);
    expect(fs.readdirSync(staging)).toEqual([]);
  });

  it('enforces the free-space floor and bounded staging slots, releasing space on delete', async () => {
    await start(digest, Number.MAX_SAFE_INTEGER);
    expect((await upload()).statusCode).toBe(507);
    expect(fs.readdirSync(staging)).toEqual([]);
    await app.close();
    await start();
    const first = await upload();
    for (let i = 0; i < 3; i++) expect((await upload()).statusCode).toBe(201);
    expect((await upload()).statusCode).toBe(429);
    await remove(first.json().id);
    expect((await upload()).statusCode).toBe(201);
  });

  it('reserves concurrent uploads and cleans up a disconnected sender on loopback', async () => {
    await start();
    await app.listen({ host: '127.0.0.1', port: 0 });
    const port = app.addresses()[0]!.port;
    const open = () => {
      const req = http.request({ host: '127.0.0.1', port, path: endpoint, method: 'POST', headers: { ...headers, 'content-length': 300_000_000 } });
      req.on('error', (err: NodeJS.ErrnoException) => { if (err.code !== 'ECONNRESET') throw err; });
      req.write(brand);
      return req;
    };
    const stored = (await upload()).json();
    const requests = [open()];
    try {
      await vi.waitFor(() => expect(fs.readdirSync(staging)).toHaveLength(2));
      // One open slot, but a second full reservation would exceed the aggregate byte limit.
      expect((await upload(mp4, { 'content-length': '300000000' })).statusCode).toBe(429);
      await remove(stored.id);
      requests.push(open());
      await vi.waitFor(() => expect(fs.readdirSync(staging)).toHaveLength(2));
      expect((await upload()).statusCode).toBe(429);
    } finally {
      for (const req of requests) req.destroy();
    }
    await vi.waitFor(() => expect(fs.readdirSync(staging)).toEqual([]));
    expect((await upload()).statusCode).toBe(201);
  });

  it('denies access at expiry, sweeps disk and clears orphaned media on restart and rotation', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    await start();
    const { url, expiresAt } = (await upload()).json();
    const route = new URL(url).pathname;
    vi.setSystemTime(Date.parse(expiresAt) - 1);
    expect((await get(route)).statusCode).toBe(200);
    vi.setSystemTime(Date.parse(expiresAt));
    expect((await get(route)).statusCode).toBe(404);
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(fs.readdirSync(staging)).toEqual([]));
    const fresh = (await upload()).json();
    await app.close();
    fs.writeFileSync(path.join(staging, 'orphan'), 'partial');
    await start('a'.repeat(64));
    expect(fs.readdirSync(staging)).toEqual([]);
    expect((await get(new URL(fresh.url).pathname)).statusCode).toBe(404);
    expect((await upload()).statusCode).toBe(401);
  });
});
