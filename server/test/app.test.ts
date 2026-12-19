import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import { ExifTool } from 'exiftool-vendored';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { docToDocx } from '../src/docx.js';
import { FaceDetector } from '../src/people.js';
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

describe('photo tools', () => {
  const scene = Buffer.from('<svg width="240" height="300" xmlns="http://www.w3.org/2000/svg"><rect width="240" height="300" fill="white"/><circle cx="120" cy="150" r="76" fill="#b42815"/></svg>');
  const edit = { path: 'scene.jpg', action: 'fix', service: 'local', model: 'auto' };

  it('writes searchable portable tags to a photo and its active preview without losing the original or stale-write protection', async () => {
    await enroll();
    const original = await sharp(scene).jpeg().toBuffer();
    await uploadAdmin('', edit.path, original);
    const url = '/api/photos/tags';
    const query = `${url}?path=${edit.path}`;
    const draft = (await admin('POST', '/api/photos', edit)).json().id;
    const { rev } = (await admin('GET', query)).json();
    const tags = ['Lake day', 'Evergreens'];
    const body = { path: edit.path, tags, rev, draft };
    expect((await admin('PUT', url, { ...body, tags: [false] })).statusCode).toBe(400);
    const updated = await admin('PUT', url, body);
    expect(updated.statusCode, updated.body).toBe(200);
    expect((await admin('PUT', url, body)).statusCode).toBe(409);
    expect((await admin('GET', query)).json().tags).toEqual(tags);
    expect((await admin('GET', '/api/search?q=Evergreens')).json().hits[0].path).toBe(edit.path);
    const archive = (await admin('GET', `/api/versions?path=${edit.path}`)).json().versions[0];
    expect((await admin('GET', `/api/image?path=${edit.path}&version=${archive.id}`)).rawPayload).toEqual(original);
    expect((await admin('POST', `/api/photos/${draft}/save`)).statusCode).toBe(200);
    const png = await admin('GET', '/api/download?path=scene.jpg&format=png');
    await uploadAdmin('', 'copy.png', png.rawPayload);
    const copy = (await admin('GET', `${url}?path=copy.png`)).json();
    expect(copy.tags).toEqual(tags);
    expect((await admin('GET', '/api/search?q=Evergreens')).json().hits).toHaveLength(2);
    expect((await admin('PUT', url, { path: 'copy.png', tags: [], rev: copy.rev })).statusCode).toBe(200);
    expect((await admin('GET', '/api/search?q=Evergreens')).json().hits).toHaveLength(1);
    const gif = await admin('GET', '/api/download?path=scene.jpg&format=gif');
    await uploadAdmin('', 'export.gif', gif.rawPayload);
    expect((await admin('GET', `${url}?path=export.gif`)).json().tags).toEqual(tags);
  }, 20000);

  it('previews then prefixes the local Date Taken, preserving names and skipping undated or already dated files', async () => {
    await enroll();
    const dir = path.join(dataDir, 'files', 'Trip');
    fs.mkdirSync(dir);
    const name = 'IMG_1234.final.JPG';
    const file = path.join(dir, name);
    const original = await sharp(scene).withExif({ IFD2: { DateTimeOriginal: '2026:03:20 23:45:00', OffsetTimeOriginal: '-07:00' } }).jpeg().toBuffer();
    fs.writeFileSync(file, original);
    fs.writeFileSync(path.join(dir, 'second.jpg'), original);
    await sharp(scene).withExif({ IFD2: { DateTimeDigitized: '2025:01:01 12:00:00' } }).jpeg().toFile(path.join(dir, 'scan.jpg'));
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'notes');
    const url = '/api/rename-by-date';
    const paths = [`Trip/${name}`, 'Trip/second.jpg', 'Trip/scan.jpg', 'Trip/notes.txt', 'Trip'];
    await admin('POST', '/api/favorites', { path: paths[0] });
    const preview = await admin('POST', url, { items: paths.map((path) => ({ path })) });
    const dated = `2026.03.20 - ${name}`;
    expect(preview.json().rows).toMatchObject([
      { path: paths[0], name: dated, rev: expect.any(String) },
      { path: paths[1], name: '2026.03.20 - second.jpg' },
      { path: paths[2], reason: 'No Date Taken' },
      { path: paths[3], reason: 'No Date Taken' },
      { path: paths[4], reason: 'Folder' },
    ]);
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.existsSync(path.join(dir, dated))).toBe(false);
    const items = preview.json().rows.slice(0, 2);
    const result = await admin('POST', url, { items, apply: true });
    expect(result.json().rows).toEqual(items);
    expect(fs.readFileSync(path.join(dir, dated))).toEqual(original);
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.existsSync(path.join(dir, '2026.03.20 - second.jpg'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'scan.jpg'))).toBe(true);
    expect((await admin('GET', '/api/files')).json().favorites).toContainEqual(expect.objectContaining({ path: `Trip/${dated}` }));
    const again = await admin('POST', url, { items: [{ path: `Trip/${dated}` }] });
    expect(again.json().rows[0].reason).toBe('Already dated');
  });

  it('skips changed files and name conflicts after the preview without blocking the remaining renames', async () => {
    await enroll();
    const dir = path.join(dataDir, 'files');
    const photo = await sharp(scene).withExif({ IFD2: { DateTimeOriginal: '2024:02:29 10:00:00' } }).jpeg().toBuffer();
    const paths = ['a.jpg', 'b.jpg', 'c.jpg'];
    for (const name of paths) fs.writeFileSync(path.join(dir, name), photo);
    const url = '/api/rename-by-date';
    const items = (await admin('POST', url, { items: paths.map((path) => ({ path })) })).json().rows;
    fs.writeFileSync(path.join(dir, 'a.jpg'), 'replacement');
    const clash = path.join(dir, '2024.02.29 - b.jpg');
    fs.writeFileSync(clash, 'keep');
    const result = await admin('POST', url, { items, apply: true });
    expect(result.json().rows).toMatchObject([
      { reason: 'File changed since preview' }, { reason: 'Name already taken' }, { name: '2024.02.29 - c.jpg' },
    ]);
    expect(fs.readFileSync(clash, 'utf8')).toBe('keep');
    expect(fs.readFileSync(path.join(dir, 'a.jpg'), 'utf8')).toBe('replacement');
    expect(fs.readFileSync(path.join(dir, 'b.jpg'))).toEqual(photo);
    expect(fs.readFileSync(path.join(dir, '2024.02.29 - c.jpg'))).toEqual(photo);
  });

  it('quick renames using the local capture date, nearest offline city and under seven words, retaining an open draft', async () => {
    await enroll();
    const file = path.join(dataDir, 'files', edit.path);
    await sharp(scene).jpeg().toFile(file);
    const tool = new ExifTool();
    try {
      await tool.write(file, { DateTimeOriginal: '2011:08:07 23:35:01', GPSLatitude: 47.60621, GPSLongitude: -122.33207,
        Description: 'Skyline: across / the lake at dusk over the mountains' }, { writeArgs: ['-overwrite_original'] });
    } finally {
      await tool.end();
    }
    const draft = (await admin('POST', '/api/photos', edit)).json().id;
    const rename = await admin('POST', '/api/rename', { path: edit.path, quickPhoto: true, draft });
    const expected = '2011.08.07 - Seattle - Skyline across the lake at dusk.jpg';
    expect(rename.json()).toMatchObject({ path: expected });
    expect((await admin('POST', `/api/photos/${draft}/save`)).json().path).toBe(expected);
    expect((await admin('GET', `/api/versions?path=${encodeURIComponent(expected)}`)).json().versions).toHaveLength(1);
  }, 20000);

  it('quick rename skips missing fields and never overwrites matching dates', async () => {
    await enroll();
    const file = path.join(dataDir, 'files', edit.path);
    await sharp(scene).jpeg().toFile(file);
    fs.utimesSync(file, new Date('2024-05-06T12:00Z'), new Date('2024-05-06T12:00Z'));
    const clash = path.join(dataDir, 'files', '2024.05.06.jpg');
    fs.writeFileSync(clash, 'keep');
    expect((await admin('POST', '/api/rename', { path: edit.path, quickPhoto: true })).json().path).toBe('2024.05.06 (1).jpg');
    expect((await admin('POST', '/api/rename', { path: '2024.05.06 (1).jpg', quickPhoto: true })).json().path).toBe('2024.05.06 (1).jpg');
    expect(fs.readFileSync(clash, 'utf8')).toBe('keep');
  });

  it('retains capture details and GPS through rotation, editing, download and history without exposing server paths', async () => {
    await enroll();
    const file = path.join(dataDir, 'files', edit.path);
    await sharp(scene).withMetadata({ orientation: 6 }).jpeg().toFile(file);
    const tool = new ExifTool();
    try {
      await tool.write(file, { Make: 'Pocket', Model: 'Camera', DateTimeOriginal: '2011:08:07 23:35:01', OffsetTimeOriginal: '-07:00',
        GPSLatitude: 12.345, GPSLongitude: -56.78, Description: 'Original note' }, { writeArgs: ['-overwrite_original'] });
    } finally {
      await tool.end();
    }
    const url = '/api/photos/metadata?path=scene.jpg';
    const expected = { Device: 'Pocket Camera', Taken: '2011-08-07 23:35:01 -07:00', GPS: '12.345000, -56.780000', Description: 'Original note' };
    expect((await admin('GET', url, undefined, { cookie: '' })).statusCode).toBe(401);
    const original = await admin('GET', url);
    expect(original.json()).toMatchObject(expected);
    expect(original.json()).not.toHaveProperty('SourceFile');
    const preview = (await admin('POST', '/api/photos', edit)).json();
    expect(preview.warnings).toEqual([]);
    expect((await admin('GET', `${url}&draft=${preview.id}`)).json()).toMatchObject(expected);
    const saved = (await admin('POST', `/api/photos/${preview.id}/save`)).json();
    expect((await admin('GET', url)).json()).toMatchObject({ ...expected, Pixels: '300 × 240' });
    expect((await admin('GET', `${url}&version=${saved.previous}`)).json()).toMatchObject({ ...expected, Pixels: '240 × 300' });
    const png = await admin('GET', '/api/download?path=scene.jpg&format=png');
    await uploadAdmin('', 'converted.png', png.rawPayload);
    expect((await admin('GET', '/api/photos/metadata?path=converted.png')).json()).toMatchObject(expected);
    expect((await sharp(png.rawPayload).metadata()).orientation ?? 1).toBe(1);
  }, 20000);

  it('merges upscaled photos of another file type into the originals as the newest version, copying details only when asked', async () => {
    await enroll();
    const tool = new ExifTool();
    try {
      for (const name of ['IMG_1', 'IMG_2', 'IMG_3']) {
        const file = path.join(dataDir, 'files', `${name}.jpg`);
        await sharp(scene).jpeg().toFile(file);
        await tool.write(file, { Make: 'Pocket', DateTimeOriginal: '2011:08:07 23:35:01', GPSLatitude: 12.345, GPSLongitude: -56.78 }, { writeArgs: ['-overwrite_original'] });
      }
    } finally {
      await tool.end();
    }
    const png = await sharp(scene).png().toBuffer();
    const files = [
      { name: 'IMG_1.png', conflict: 'merge', mergeInto: 'IMG_1.jpg', inherit: true },
      { name: 'img_2.png', conflict: 'merge', mergeInto: 'IMG_2.jpg', inherit: false },
      { name: 'IMG_3.png', conflict: 'rename', mergeInto: 'IMG_3.jpg', inherit: true },
      { name: 'IMG_4.png', conflict: 'merge', mergeInto: 'IMG_1.jpg', inherit: true },
    ];
    const head = Buffer.from(JSON.stringify({ dir: '', files: files.map((f) => ({ folder: '', size: png.length, ...f })) }));
    const len = Buffer.alloc(4);
    len.writeUInt32BE(head.length);
    const res = await app.inject({
      method: 'POST',
      url: '/api/uploads/batch',
      headers: { host: ADMIN, origin: `https://${ADMIN}`, cookie, 'content-type': 'application/octet-stream' },
      payload: Buffer.concat([len, head, ...files.map(() => png)]),
    });
    const results = res.json().results;
    expect(results[0]).toMatchObject({ name: 'IMG_1.png', merged: true, inherited: true });
    expect(results[1]).toMatchObject({ name: 'IMG_2.png', merged: true });
    expect(results[1].inherited).toBeUndefined();
    expect(results[2]).toMatchObject({ name: 'IMG_3.png', inherited: true });
    expect(results[3].error).toBeTruthy();

    const dir = path.join(dataDir, 'files');
    expect(fs.readdirSync(dir).filter((n) => !n.startsWith('.')).sort()).toEqual(['IMG_1.png', 'IMG_2.png', 'IMG_3.jpg', 'IMG_3.png']);
    const gps = (name: string) => admin('GET', `/api/photos/metadata?path=${name}`).then((r) => r.json().GPS);
    expect(await gps('IMG_1.png')).toBe('12.345000, -56.780000');
    expect(await gps('IMG_3.png')).toBe('12.345000, -56.780000');
    expect(await gps('IMG_2.png')).toBeUndefined();
    const history = (await admin('GET', '/api/versions?path=IMG_1.png')).json();
    expect(history.versions).toHaveLength(1);
    expect(history.versions[0]).toMatchObject({ photoExt: 'jpg', reason: 'upload' });
  }, 30000);

  it('embeds a caption from the newest enabled Luna with no tools and keeps the edited preview if captioning fails', async () => {
    await app.close();
    await start({ photoKeys: { copilot: 'test-only' } });
    await enroll();
    await uploadAdmin('', edit.path, await sharp(scene).withExif({ IFD0: { ImageDescription: 'Existing caption' } }).jpeg().toBuffer());
    const sendAndWait = vi.fn().mockResolvedValueOnce({ data: { content: 'A red circle on white.' } }).mockRejectedValueOnce(new Error('offline'));
    const session = vi.fn().mockImplementation(() => ({
      sendAndWait,
      rpc: { tools: { initializeAndValidate: vi.fn(), execute: async () => ({
        resultType: 'success', contents: [{ type: 'image', mimeType: 'image/png', data: (await sharp(scene).png().toBuffer()).toString('base64') }],
      }) } },
    }));
    vi.doMock('@microsoft/copilot-sdk', () => ({
      RuntimeConnection: { forSpawnedStdio: vi.fn() },
      CopilotClient: class {
        start = vi.fn();
        stop = vi.fn();
        rpc = { models: { list: async () => ({ imageModels: [{ id: 'editor', name: 'Editor', isDefault: true, availability: 'available', supportedOperations: ['edit'] }] }) } };
        listModels = async () => ['gpt-5.6-luna', 'gpt-6-sol', 'gpt-6-luna', 'gpt-10-luna', 'gpt-11-luna'].map((id) => ({
          id, name: id, capabilities: { supports: { vision: !id.startsWith('gpt-11') } }, policy: { state: id.startsWith('gpt-10') ? 'disabled' : 'enabled' },
        }));
        createSession = session;
      },
    }));
    try {
      const body = { ...edit, action: 'restore', service: 'copilot', model: 'editor', describe: true };
      const draft = (await admin('POST', '/api/photos', body)).json();
      expect(draft).toMatchObject({ captionModel: 'gpt-6-luna', warnings: [] });
      expect(session.mock.calls[1]![0]).toMatchObject({ model: 'gpt-6-luna', tools: { availableTools: [] } });
      expect((await admin('GET', `/api/photos/metadata?path=scene.jpg&draft=${draft.id}`)).json().Description).toContain('A red circle on white.');
      expect((await admin('GET', '/api/photos/metadata?path=scene.jpg')).json().Description).toBe('Existing caption');
      const failed = (await admin('POST', '/api/photos', body)).json();
      expect(failed.warnings).toHaveLength(1);
      expect((await admin('GET', `/api/photos/${failed.id}`)).statusCode).toBe(200);
      expect(sendAndWait).toHaveBeenCalledTimes(2);
    } finally {
      vi.doUnmock('@microsoft/copilot-sdk');
    }
  }, 20000);

  it('converts full-size images, caches by revision and offers the same formats on shared folder downloads', async () => {
    await enroll();
    await admin('POST', '/api/folders', { path: '', name: 'Photos' });
    await uploadAdmin('Photos', 'scene.svg', scene);
    const url = '/api/download?path=Photos/scene.svg&format=';
    for (const format of ['jpg', 'png', 'webp', 'gif', 'tiff']) {
      const res = await admin('GET', url + format);
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-disposition']).toContain(`scene.${format}`);
      expect(await sharp(res.rawPayload).metadata()).toMatchObject({ format: format === 'jpg' ? 'jpeg' : format, width: 240, height: 300 });
    }
    const cache = path.join(dataDir, 'previews');
    const files = fs.readdirSync(cache);
    const original = await admin('GET', url + 'jpg');
    expect(fs.readdirSync(cache)).toEqual(files);
    expect((await admin('GET', url + 'exe')).statusCode).toBe(400);
    const link = (await admin('POST', '/api/shares', { path: 'Photos', expiresInSeconds: null })).json();
    const base = new URL(link.url).pathname;
    expect((await content(base)).body).toContain('format=tiff');
    expect((await content(`${base}scene.svg?download=1&format=jpg`)).rawPayload).toEqual(original.rawPayload);
    fs.writeFileSync(path.join(dataDir, 'files', 'Photos', 'scene.svg'), scene.toString().replace('#b42815', '#1534b4'));
    expect((await admin('GET', url + 'jpg')).rawPayload.equals(original.rawPayload)).toBe(false);
  });

  it('keeps alpha in PNG, flattens it to white for JPG and carries print density into TIFF', async () => {
    await enroll();
    const data = await sharp({ create: { width: 20, height: 10, channels: 4, background: '#0000' } }).withMetadata({ density: 300 }).webp().toBuffer();
    await uploadAdmin('', 'clear.webp', data);
    const download = async (format: string) => sharp((await admin('GET', `/api/download?path=clear.webp&format=${format}`)).rawPayload);
    expect((await (await download('png')).raw().toBuffer())[3]).toBe(0);
    expect([...(await (await download('jpg')).raw().toBuffer()).subarray(0, 3)]).toEqual([255, 255, 255]);
    expect((await (await download('tiff')).metadata()).density).toBe(300);
  });

  it('uses an actual cutout mask, saves only on request and restores the old file format, history and share', async () => {
    await enroll();
    const bytes = await sharp(scene).jpeg().toBuffer();
    await uploadAdmin('', edit.path, bytes);
    const link = new URL((await admin('POST', '/api/shares', { path: edit.path, expiresInSeconds: null })).json().url).pathname;
    const draft = await admin('POST', '/api/photos', { ...edit, action: 'transparent', model: 'u2netp' });
    expect(draft.statusCode, draft.body).toBe(200);
    const url = `/api/photos/${draft.json().id}`;
    const preview = await admin('GET', url);
    const raw = await sharp(preview.rawPayload).raw().toBuffer();
    expect(raw[3]).toBe(0);
    expect(raw[(150 * 240 + 120) * 4 + 3]).toBeGreaterThan(240);
    expect((await content(link)).rawPayload).toEqual(bytes);
    const clash = path.join(dataDir, 'files', 'scene.png');
    fs.writeFileSync(clash, 'unrelated file');
    expect((await admin('POST', `${url}/save`)).statusCode).toBe(409);
    expect(fs.readFileSync(clash, 'utf8')).toBe('unrelated file');
    fs.unlinkSync(clash);
    const saved = (await admin('POST', `${url}/save`)).json();
    expect(saved.path).toBe('scene.png');
    expect((await content(link)).rawPayload).toEqual(preview.rawPayload);
    expect(fs.readdirSync(path.join(dataDir, 'files'))).toEqual(['scene.png']);
    const history = (await admin('GET', '/api/versions?path=scene.png')).json();
    expect(saved.previous).toBe(history.versions[0].id);
    expect(history.current.photoNote).toContain('AI');
    expect(history.versions[0].photoExt).toBe('jpg');
    const archived = await admin('GET', `/api/image?path=scene.png&version=${history.versions[0].id}`);
    expect(archived.headers['content-type']).toBe('image/jpeg');
    expect(archived.rawPayload).toEqual(bytes);
    expect((await admin('GET', '/api/image?path=scene.png')).rawPayload).toEqual(preview.rawPayload);
    expect((await admin('GET', '/api/image?path=scene.png&version=missing')).statusCode).toBe(404);
    const restore = await admin('POST', '/api/versions/restore', { path: 'scene.png', id: history.versions[0].id });
    expect(restore.json().path).toBe('scene.jpg');
    expect((await content(link)).rawPayload).toEqual(bytes);
    expect((await admin('GET', '/api/versions?path=scene.jpg')).json().versions).toHaveLength(0);
    expect(fs.readdirSync(path.join(dataDir, 'versions'))).toEqual([]);
  });

  it('uses small queue thumbnails and can cut out a corrected photo without modifying its original', async () => {
    await enroll();
    const source = await sharp(scene).jpeg().toBuffer();
    await uploadAdmin('', edit.path, source);
    const thumb = await admin('GET', '/api/image?path=scene.jpg&thumb=1');
    expect(thumb.headers['content-type']).toBe('image/webp');
    expect(await sharp(thumb.rawPayload).metadata()).toMatchObject({ width: 102, height: 128 });
    const gallery = await admin('GET', '/api/image?path=scene.jpg&thumb=gallery');
    expect(await sharp(gallery.rawPayload).metadata()).toMatchObject({ width: 240, height: 300, format: 'webp' });
    const preview = await admin('POST', '/api/photos', { ...edit, extras: ['wow'], cutout: true });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json().name).toBe('scene.png');
    const result = await admin('GET', `/api/photos/${preview.json().id}`);
    const pixels = await sharp(result.rawPayload).raw().toBuffer();
    const original = await sharp(source).ensureAlpha().raw().toBuffer();
    const center = (150 * 240 + 120) * 4;
    expect(pixels[3]).toBe(0);
    expect(pixels[center + 3]).toBeGreaterThan(240);
    expect(pixels.subarray(center, center + 3)).not.toEqual(original.subarray(center, center + 3));
    expect((await admin('GET', '/api/image?path=scene.jpg')).rawPayload).toEqual(source);
  });

  it('rejects invalid photo instructions and contradictory background options before any model call', async () => {
    await enroll();
    for (const invalid of [{ instructions: 123 }, { instructions: 'x'.repeat(1201) }, { cutout: 'true' }, { describe: 'true' },
      { upscale: 8 }, { upscale: '2' }, { upscale: 2, extras: ['print'] }, { upscale: 4, action: 'transparent' },
      { action: 'transparent', cutout: true }, { action: 'transparent', extras: ['noise'] }, { extras: ['invalid'] }]) {
      expect((await admin('POST', '/api/photos', { ...edit, service: 'openai', ...invalid })).statusCode).toBe(400);
    }
  });

  it('restricts archived drawings to their file and keeps the locked-down SVG preview policy', async () => {
    await enroll();
    await uploadAdmin('', 'scene.svg', scene);
    await uploadAdmin('', 'other.svg', scene);
    const { rev } = (await admin('GET', '/api/text?path=scene.svg')).json();
    await admin('PUT', '/api/text', { path: 'scene.svg', text: '<svg/>', rev });
    const { id } = (await admin('GET', '/api/versions?path=scene.svg')).json().versions[0];
    const earlier = await admin('GET', `/api/image?path=scene.svg&version=${id}`);
    expect(earlier.rawPayload).toEqual(scene);
    expect(earlier.headers['content-security-policy']).toContain('sandbox');
    expect((await admin('GET', `/api/image?path=other.svg&version=${id}`)).statusCode).toBe(404);
    expect((await admin('GET', `/api/image?path=scene.svg&version=${id}`, undefined, { cookie: '' })).statusCode).toBe(401);
  });

  it('lists general Copilot models only when they can analyze photo previews', async () => {
    await app.close();
    await start({ photoKeys: { copilot: 'test-only' } });
    await enroll();
    const capabilities = { supports: { vision: true } };
    vi.doMock('@microsoft/copilot-sdk', () => ({
      RuntimeConnection: { forSpawnedStdio: vi.fn() },
      CopilotClient: class {
        start = vi.fn();
        stop = vi.fn();
        listModels = async () => [
          { id: 'general', name: 'General', capabilities },
          { id: 'text', name: 'Text', capabilities: { supports: { vision: false } } },
          { id: 'unknown', name: 'Unknown', capabilities: {} },
          { id: 'disabled', name: 'Disabled', capabilities, policy: { state: 'disabled' } },
          { id: 'png', name: 'PNG only', capabilities: { ...capabilities, limits: { vision: { supported_media_types: ['image/png'] } } } },
        ];
      },
    }));
    try {
      const result = await admin('GET', '/api/photos/models?service=copilot&action=fix');
      expect(result.json()).toEqual({ models: [{ id: 'general', name: 'General' }] });
    } finally {
      vi.doUnmock('@microsoft/copilot-sdk');
    }
  });

  it('uses the authorized Copilot image editor directly for restoration, never a vision chat or local fallback', async () => {
    await app.close();
    await start({ photoKeys: { copilot: 'test-only' } });
    await enroll();
    await uploadAdmin('', edit.path, await sharp(scene).jpeg().toBuffer());
    const png = await sharp(scene).resize(640, 800).png().toBuffer();
    const editor = { id: 'image-editor', name: 'Image Editor' };
    const execute = vi.fn()
      .mockResolvedValueOnce({ resultType: 'success', contents: [{ type: 'image', mimeType: 'image/png', data: png.toString('base64') }] })
      .mockResolvedValueOnce({ resultType: 'success', textResultForLlm: 'No picture' });
    vi.doMock('@microsoft/copilot-sdk', () => ({
      RuntimeConnection: { forSpawnedStdio: vi.fn() },
      CopilotClient: class {
        start = vi.fn();
        stop = vi.fn();
        rpc = { models: { list: async () => ({
          models: [{ id: 'chat', capabilities: { supports: { vision: true } } }],
          imageModels: [{ ...editor, isDefault: true, supportedOperations: ['edit'], availability: 'available' }],
        }) } };
        createSession = async () => ({ rpc: { tools: { initializeAndValidate: vi.fn(), execute } } });
      },
    }));
    try {
      const list = await admin('GET', '/api/photos/models?service=copilot&action=restore');
      expect(list.json().models).toEqual([editor]);
      const body = { ...edit, service: 'copilot', action: 'restore', model: editor.id };
      const draft = await admin('POST', '/api/photos', body);
      expect(draft.json()).toMatchObject({ width: 640, height: 800, original: { width: 240, height: 300 } });
      const call = execute.mock.calls[0]![0];
      expect(call.name).toBe('image_generation');
      expect(call.arguments.prompt).toContain('Intelligently upscale');
      expect(call.arguments.prompt).toContain('Never replace, redraw, reshape or beautify a face');
      expect(call.arguments.prompt).toContain('leave that detail soft or obscured rather than guessing');
      expect(call.arguments.input_images).toHaveLength(1);
      expect(fs.existsSync(call.arguments.input_images[0].path)).toBe(false);
      expect((await admin('POST', '/api/photos', body)).statusCode).toBe(422);
      expect(execute).toHaveBeenCalledTimes(2);
    } finally {
      vi.doUnmock('@microsoft/copilot-sdk');
    }
  });

  it('applies Claude guidance locally, rejecting invalid adjustments without saving', async () => {
    await app.close();
    await start({ photoKeys: { claude: 'test-only' } });
    await enroll();
    const source = await sharp(scene).jpeg().toBuffer();
    await uploadAdmin('', edit.path, source);
    const body = { ...edit, service: 'claude', model: 'claude-vision' };
    const plan = { brightness: 1.2, saturation: 1.1, contrast: 1, warmth: 0.05, sharpen: 1, shadows: 0.1 };
    const transport = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ data: [{ id: body.model }] }))
      .mockResolvedValueOnce(Response.json({ content: [{ type: 'text', text: JSON.stringify(plan) }] }))
      .mockResolvedValueOnce(Response.json({ content: [{ type: 'text', text: JSON.stringify({ ...plan, brightness: 20 }) }] }));
    try {
      const draft = await admin('POST', '/api/photos', body);
      expect(draft.statusCode, draft.body).toBe(200);
      const result = (await admin('GET', `/api/photos/${draft.json().id}`)).rawPayload;
      expect(await sharp(result).metadata()).toMatchObject({ width: 240, height: 300, format: 'jpeg' });
      expect(result.equals(source)).toBe(false);
      expect((await admin('POST', '/api/photos', body)).statusCode).toBe(422);
      expect((await admin('GET', '/api/download?path=scene.jpg')).rawPayload).toEqual(source);
    } finally {
      transport.mockRestore();
    }
  });

  it('refuses an unlisted model and a stale save, and produces a full 16x20 print preview', async () => {
    await enroll();
    await uploadAdmin('', edit.path, await sharp(scene).jpeg().toBuffer());
    expect((await admin('POST', '/api/photos', { ...edit, model: 'unknown' })).statusCode).toBe(400);
    const draft = await admin('POST', '/api/photos', { ...edit, extras: ['family', 'print'] });
    expect(draft.statusCode, draft.body).toBe(200);
    const url = `/api/photos/${draft.json().id}`;
    expect(await sharp((await admin('GET', url)).rawPayload).metadata()).toMatchObject({ width: 4800, height: 6000, density: 300 });
    fs.writeFileSync(path.join(dataDir, 'files', edit.path), 'a more recent upload');
    expect((await admin('POST', `${url}/save`)).statusCode).toBe(409);
    expect((await admin('DELETE', url)).statusCode).toBe(200);
    expect((await admin('GET', url)).statusCode).toBe(404);
  });

  it('upscales a smaller editor result from the original dimensions and refuses oversized requests before editing', async () => {
    await app.close();
    await start({ photoKeys: { openai: 'test-only' } });
    await enroll();
    const model = 'gpt-image-1.5';
    const body = { ...edit, service: 'openai', action: 'restore', model };
    await uploadAdmin('', edit.path, await sharp(scene).resize(132, 235).jpeg().toBuffer());
    await uploadAdmin('', 'large.jpg', await sharp(scene).resize(2100, 2000).jpeg().toBuffer());
    const smaller = await sharp(scene).resize(94, 167).png().toBuffer();
    const transport = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ data: [{ id: model }] }))
      .mockResolvedValueOnce(Response.json({ data: [{ b64_json: smaller.toString('base64') }] }));
    try {
      expect((await admin('POST', '/api/photos', { ...body, path: 'large.jpg', upscale: 4 })).statusCode).toBe(413);
      const draft = await admin('POST', '/api/photos', body);
      expect(draft.json()).toMatchObject({ original: { width: 132, height: 235 }, width: 264, height: 470 });
      const result = await admin('GET', `/api/photos/${draft.json().id}`);
      expect(await sharp(result.rawPayload).metadata()).toMatchObject({ width: 264, height: 470 });
      expect(transport).toHaveBeenCalledTimes(2);
    } finally {
      transport.mockRestore();
    }
  }, 15000);

  it('uses local 4× upscaling across tile boundaries and preserves transparency after saving', async () => {
    await enroll();
    const subject = await sharp(scene).resize(173, 201).png().toBuffer();
    await uploadAdmin('', 'subject.png', subject);
    const draft = await admin('POST', '/api/photos', { ...edit, path: 'subject.png', upscale: 4, cutout: true });
    expect(draft.statusCode, draft.body).toBe(200);
    expect(draft.json()).toMatchObject({ width: 692, height: 804 });
    expect((await admin('POST', `/api/photos/${draft.json().id}/save`)).statusCode).toBe(200);
    const saved = (await admin('GET', '/api/image?path=subject.png')).rawPayload;
    const { data, info } = await sharp(saved).raw().toBuffer({ resolveWithObject: true });
    expect(info).toMatchObject({ width: 692, height: 804, channels: 4 });
    expect(data[3]).toBe(0);
    expect(data[(402 * 692 + 346) * 4 + 3]).toBeGreaterThan(240);
  }, 15000);

  it('saves a background removal without polling and restores the original file and format from History', async () => {
    await enroll();
    const original = await sharp(scene).jpeg().toBuffer();
    await uploadAdmin('', edit.path, original);
    const started = await admin('POST', '/api/photos/jobs', { ...edit, cutout: true });
    expect(started.statusCode).toBe(202);
    await vi.waitFor(async () => {
      expect((await admin('GET', '/api/versions?path=scene.png')).json().versions).toHaveLength(1);
    }, { timeout: 10000, interval: 100 });
    const enhanced = await admin('GET', '/api/download?path=scene.png');
    expect(await sharp(enhanced.rawPayload).metadata()).toMatchObject({ format: 'png', hasAlpha: true });
    // History can show the saved photo while the job is still cleaning up.
    const job = await vi.waitFor(async () => {
      const poll = (await admin('GET', `/api/photos/jobs/${started.json().id}`)).json();
      expect(poll.status).not.toBe('running');
      return poll;
    }, { timeout: 3000, interval: 50 });
    expect(job).toMatchObject({ status: 'done', result: { path: 'scene.png', previous: expect.any(String) } });
    const { result } = job;
    expect((await admin('GET', `/api/image?path=scene.png&version=${result.previous}`)).rawPayload.equals(original)).toBe(true);
    const restored = await admin('POST', '/api/versions/restore', { path: result.path, id: result.previous });
    expect(restored.json().path).toBe(edit.path);
    expect((await admin('GET', '/api/download?path=scene.jpg')).rawPayload.equals(original)).toBe(true);
  }, 15000);

  it('offers the enhancement for download if a conflicting file prevents automatic saving', async () => {
    await enroll();
    const original = await sharp(scene).jpeg().toBuffer();
    const other = await sharp(scene).resize(10, 10).png().toBuffer();
    await uploadAdmin('', edit.path, original);
    await uploadAdmin('', 'scene.png', other);
    const started = await admin('POST', '/api/photos/jobs', { ...edit, cutout: true });
    const failed = await vi.waitFor(async () => {
      const poll = (await admin('GET', `/api/photos/jobs/${started.json().id}`)).json();
      expect(poll).toMatchObject({ status: 'error', statusCode: 409, downloadId: expect.any(String) });
      return poll;
    }, { timeout: 10000, interval: 100 });
    const recovery = await admin('GET', `/api/photos/${failed.downloadId}?download=1`);
    expect(await sharp(recovery.rawPayload).metadata()).toMatchObject({ width: 240, height: 300, hasAlpha: true });
    expect((await admin('GET', '/api/download?path=scene.jpg')).rawPayload.equals(original)).toBe(true);
    expect((await admin('GET', '/api/download?path=scene.png')).rawPayload.equals(other)).toBe(true);
  }, 15000);

  it('saves each async enhancement once, enforces per-user locking, and releases the lock after errors', async () => {
    await app.close();
    await start({ photoKeys: { openai: 'test-only' } });
    await enroll();
    await uploadAdmin('', edit.path, await sharp(scene).resize(120, 120).jpeg().toBuffer());
    const edited = await sharp(scene).resize(240, 240).png().toBuffer();
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const transport = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ data: [{ id: 'gpt-image-1.5' }] }))
      .mockImplementationOnce(async () => {
        await firstGate;
        return Response.json({ data: [{ b64_json: edited.toString('base64') }] });
      })
      .mockImplementation(async () => new Response('bad gateway', { status: 502 }));
    try {
      const started = await admin('POST', '/api/photos/jobs', { ...edit, service: 'openai', action: 'restore', model: 'gpt-image-1.5' });
      expect(started.statusCode).toBe(202);
      const { id } = started.json();
      expect((await admin('POST', '/api/photos/jobs', { ...edit, service: 'openai', action: 'restore', model: 'gpt-image-1.5' })).statusCode).toBe(409);
      expect((await admin('GET', `/api/photos/jobs/${id}`)).json().status).toBe('running');
      releaseFirst();
      let done: { status: string; result?: { id: string; width: number; height: number } } = { status: 'running' };
      await vi.waitFor(async () => {
        done = (await admin('GET', `/api/photos/jobs/${id}`)).json();
        expect(done.status).toBe('done');
      }, { timeout: 10000, interval: 50 });
      expect(done.result).toMatchObject({ width: 240, height: 240, path: edit.path, previous: expect.any(String) });
      expect((await admin('GET', `/api/photos/jobs/${id}`)).json()).toEqual(done);
      expect((await admin('GET', `/api/photos/${done.result!.id}`)).statusCode).toBe(404);
      expect((await admin('GET', '/api/versions?path=scene.jpg')).json().versions).toHaveLength(1);
      expect(await sharp((await admin('GET', '/api/download?path=scene.jpg')).rawPayload).metadata()).toMatchObject({ width: 240, height: 240 });

      // An erroring job reports its failure via polling and releases the lock for the next photo.
      const failing = await admin('POST', '/api/photos/jobs', { ...edit, service: 'openai', action: 'restore', model: 'gpt-image-1.5' });
      expect(failing.statusCode).toBe(202);
      let failed: { status: string; statusCode?: number; error?: string; code?: string; hint?: string } = { status: 'running' };
      await vi.waitFor(async () => {
        failed = (await admin('GET', `/api/photos/jobs/${failing.json().id}`)).json();
        expect(failed.status).toBe('error');
      }, { timeout: 10000, interval: 50 });
      expect(failed.statusCode).toBe(422);
      expect(failed.error).toContain('502');
      expect(failed.code).toBe('transient');
      expect((await admin('GET', '/api/versions?path=scene.jpg')).json().versions).toHaveLength(1);
      expect(failed.hint).toBeTruthy();

      const next = await admin('POST', '/api/photos/jobs', { ...edit, upscale: 1 });
      expect(next.statusCode).toBe(202);
      await vi.waitFor(async () => {
        expect((await admin('GET', `/api/photos/jobs/${next.json().id}`)).json().status).toBe('done');
      }, { timeout: 10000, interval: 50 });
    } finally {
      releaseFirst();
      transport.mockRestore();
    }
  }, 15000);

  it('upscales larger photos across parallel worker bands with exact dimensions and smooth boundaries', async () => {
    await enroll();
    const gradient = Buffer.alloc(520 * 520 * 3);
    for (let y = 0; y < 520; y++) {
      for (let x = 0; x < 520; x++) {
        const i = (y * 520 + x) * 3;
        gradient[i] = Math.round((x / 519) * 255);
        gradient[i + 1] = Math.round((y / 519) * 255);
        gradient[i + 2] = 128;
      }
    }
    const source = await sharp(gradient, { raw: { width: 520, height: 520, channels: 3 } }).png().toBuffer();
    await uploadAdmin('', 'gradient.png', source);
    const draft = await admin('POST', '/api/photos', { ...edit, path: 'gradient.png', upscale: 2 });
    expect(draft.statusCode, draft.body).toBe(200);
    expect(draft.json()).toMatchObject({ width: 1040, height: 1040, localScale: 2 });
    const result = await admin('GET', `/api/photos/${draft.json().id}`);
    const { data, info } = await sharp(result.rawPayload).raw().toBuffer({ resolveWithObject: true });
    expect(info).toMatchObject({ width: 1040, height: 1040, channels: 4 });
    // Verify no seam across the midpoint band boundary (rows 519 and 520).
    let maxDiff = 0;
    for (let x = 20; x < 1020; x++) {
      const a = (519 * 1040 + x) * 4;
      const b = (520 * 1040 + x) * 4;
      maxDiff = Math.max(maxDiff, Math.abs(data[a]! - data[b]!), Math.abs(data[a + 1]! - data[b + 1]!));
    }
    expect(maxDiff).toBeLessThan(8);
  }, 30000);

  it('saves the full image editor result without pasting original faces over the enhancement', async () => {
    await app.close();
    await start({ photoKeys: { openai: 'test-only' } });
    await enroll();
    const sample = path.resolve('node_modules', '@vladmandic', 'face-api', 'demo', 'sample4.jpg');
    const photo = await sharp(sample).resize(480, 362).png().toBuffer();
    await uploadAdmin('', 'group.png', photo);
    const edited = await sharp(photo).resize(960, 724).linear(1.15, 5).sharpen().png().toBuffer();
    const body = { path: 'group.png', service: 'openai', action: 'restore', model: 'gpt-image-2.6-flare', upscale: 2 };
    const transport = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ data: [{ id: body.model }] }))
      .mockResolvedValueOnce(Response.json({ data: [{ b64_json: edited.toString('base64') }] }));
    try {
      const draft = await admin('POST', '/api/photos', body);
      expect(draft.json()).toMatchObject({ width: 960, height: 724, warnings: [] });
      const form = transport.mock.calls[1]![1]!.body as FormData;
      expect(form.get('prompt')).toContain('Never replace, redraw, reshape or beautify a face');
      expect(form.get('prompt')).toContain('upscale and sharpen existing detail');
      expect((await admin('POST', `/api/photos/${draft.json().id}/save`)).statusCode).toBe(200);
      const saved = await sharp(path.join(dataDir, 'files', 'group.png')).raw().toBuffer();
      expect(saved.equals(await sharp(edited).raw().toBuffer())).toBe(true);
    } finally {
      transport.mockRestore();
    }
  });

  it('requests a balanced 2.5K Sunburst edit by default and supports Max 4K when requested', async () => {
    await app.close();
    await start({ photoKeys: { openai: 'test-only' } });
    await enroll();
    const source = await sharp(scene).resize(640, 360).jpeg().toBuffer();
    await uploadAdmin('', edit.path, source);
    const model = 'gpt-image-2.6-sunburst';
    const balancedOutput = await sharp(scene).resize(2560, 1440).jpeg().toBuffer();
    const maxOutput = await sharp(scene).resize(3840, 2160).jpeg().toBuffer();
    const transport = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ data: [{ id: 'gpt-image-2.6-flare' }, { id: model }] }))
      .mockResolvedValueOnce(Response.json({ data: [{ b64_json: balancedOutput.toString('base64') }] }))
      .mockResolvedValueOnce(Response.json({ data: [{ b64_json: maxOutput.toString('base64') }] }));
    try {
      expect((await admin('POST', '/api/photos', { ...edit, action: 'restore' })).statusCode).toBe(422);
      const balanced = await admin('POST', '/api/photos', { ...edit, action: 'restore', service: 'openai', model, extras: [] });
      expect(balanced.json()).toMatchObject({ width: 2560, height: 1440, original: { width: 640, height: 360 } });
      const form = transport.mock.calls[1]![1]!.body as FormData;
      expect(form.get('model')).toBe(model);
      expect(form.get('quality')).toBe('high');
      expect(form.get('size')).toBe('2560x1440');
      expect(form.get('output_format')).toBe('jpeg');
      expect(form.get('moderation')).toBe('low');
      expect(form.get('prompt')).toContain('Professionally restore');
      expect(form.get('prompt')).toContain('Intelligently upscale');
      expect(form.get('prompt')).toContain('Perform a final quality-control review');
      expect(form.get('prompt')).not.toContain('premium travel');

      const maxDraft = await admin('POST', '/api/photos', { ...edit, action: 'restore', service: 'openai', model, extras: [], quality: 'max' });
      expect(maxDraft.json()).toMatchObject({ width: 3840, height: 2160, original: { width: 640, height: 360 } });
      const maxForm = transport.mock.calls[2]![1]!.body as FormData;
      expect(maxForm.get('quality')).toBe('max');
      expect(maxForm.get('size')).toBe('3840x2160');
      expect((await admin('GET', '/api/download?path=scene.jpg')).rawPayload).toEqual(source);
    } finally {
      transport.mockRestore();
    }
  });

  it('automatically retries 429 rate limits, surfaces structured hints on non-retryable errors, and saves Smart upscale profiles', async () => {
    await app.close();
    await start({ photoKeys: { openai: 'test-only' } });
    await enroll();
    await uploadAdmin('', edit.path, await sharp(scene).resize(160, 120).jpeg().toBuffer());
    const output = await sharp(scene).resize(320, 240).jpeg().toBuffer();
    const transport = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ data: [{ id: 'gpt-image-2.6-sunburst' }] }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'Rate limit reached', code: 'rate_limit_exceeded' } }), { status: 429, headers: { 'retry-after': '1' } }))
      .mockResolvedValueOnce(Response.json({ data: [{ b64_json: output.toString('base64') }] }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'Blocked by safety system', code: 'moderation_blocked' } }), { status: 400 }));
    try {
      // 429 succeeds automatically on retry
      const retried = await admin('POST', '/api/photos', { ...edit, action: 'restore', service: 'openai', model: 'gpt-image-2.6-sunburst', upscale: 'auto' });
      expect(retried.statusCode, retried.body).toBe(200);
      expect(retried.json()).toMatchObject({ width: 320, height: 240 });
      expect(transport).toHaveBeenCalledTimes(3);

      // Non-retryable safety block fails immediately with structured code & hint
      const blocked = await admin('POST', '/api/photos/jobs', { ...edit, action: 'restore', service: 'openai', model: 'gpt-image-2.6-sunburst', upscale: 'auto' });
      expect(blocked.statusCode).toBe(202);
      let polled: { status: string; code?: string; hint?: string; error?: string } = { status: 'running' };
      await vi.waitFor(async () => {
        polled = (await admin('GET', `/api/photos/jobs/${blocked.json().id}`)).json();
        expect(polled.status).toBe('error');
      }, { timeout: 10000, interval: 50 });
      expect(polled).toMatchObject({ code: 'safety' });
      expect(polled.hint).toContain('Copilot');
      expect(transport).toHaveBeenCalledTimes(4);

      // Smart upscale profile round-trips cleanly
      const profile = await admin('POST', '/api/photos/profiles', { name: 'Smart Balanced', extras: ['family'], background: 'keep', upscale: 'auto' });
      expect(profile.statusCode, profile.body).toBe(200);
      expect(profile.json().profiles).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'Smart Balanced', upscale: 'auto' })]));
    } finally {
      transport.mockRestore();
    }
  });

  it('limits OpenAI to eligible models and sends each photo only its own enhancements and instructions', async () => {
    await app.close();
    await start({ photoKeys: { openai: 'test-only' } });
    await enroll();
    await uploadAdmin('', edit.path, await sharp(scene).jpeg().toBuffer());
    const png = await sharp(scene).png().toBuffer();
    const transport = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ data: [{ id: 'text-only' }, { id: 'gpt-image-1.5' }] }))
      .mockResolvedValueOnce(Response.json({ data: [{ b64_json: png.toString('base64') }] }));
    try {
      const list = await admin('GET', '/api/photos/models?service=openai&action=restore');
      expect(list.json().models.map((m: { id: string }) => m.id)).toEqual(['gpt-image-1.5']);
      const extras = ['family', 'night', 'damage', 'noise', 'glare', 'lettering', 'cleanup', 'backlight', 'straighten'];
      const draft = await admin('POST', '/api/photos', { ...edit, action: 'restore', service: 'openai', model: 'gpt-image-1.5', extras, instructions: 'Keep the porch lights warm.' });
      expect(draft.statusCode, draft.body).toBe(200);
      const form = transport.mock.calls[1]![1]!.body as FormData;
      expect(form.getAll('image')).toHaveLength(1);
      expect(form.get('prompt')).toContain('absolute facial identity');
      expect(form.get('prompt')).toContain('nighttime atmosphere');
      expect(form.get('prompt')).toContain('Preserve all existing lettering');
      expect(form.get('prompt')).toContain('Keep the porch lights warm.');
      expect(form.get('prompt')).not.toContain('premium travel');
      transport.mockResolvedValueOnce(Response.json({ data: [{ b64_json: png.toString('base64') }] }));
      await uploadAdmin('', 'second.jpg', await sharp(scene).jpeg().toBuffer());
      const second = await admin('POST', '/api/photos', { path: 'second.jpg', action: 'restore', service: 'openai', model: 'gpt-image-1.5', instructions: 'Keep blue tones.' });
      expect(second.statusCode).toBe(200);
      const secondForm = transport.mock.calls[2]![1]!.body as FormData;
      expect(secondForm.get('prompt')).toContain('Keep blue tones.');
      expect(secondForm.get('prompt')).not.toContain('porch lights');
      expect(secondForm.get('prompt')).not.toContain('Preserve all existing lettering');
    } finally {
      transport.mockRestore();
    }
  });

  describe('face drift check and repair', () => {
    const restore = { ...edit, action: 'restore', service: 'openai', model: 'gpt-image-1.5' };
    const mark = (distance: number) => ({ x: 0.5, y: 0.4, radius: 0.2, descriptor: Float32Array.from({ length: 128 }, (_, i) => (i === 0 ? distance : 0)) });

    async function setup() {
      await app.close();
      await start({ photoKeys: { openai: 'test-only' } });
      await enroll();
      await uploadAdmin('', edit.path, await sharp(scene).jpeg().toBuffer());
      const png = await sharp(scene).png().toBuffer();
      const transport = vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(Response.json({ data: [{ id: 'gpt-image-1.5' }] }))
        .mockImplementation(async () => Response.json({ data: [{ b64_json: png.toString('base64') }] }));
      return transport;
    }

    it('reports faces that changed in a normal enhancement and omits the field when detection fails', async () => {
      const transport = await setup();
      const inspect = vi.spyOn(FaceDetector.prototype, 'inspect');
      try {
        inspect.mockResolvedValueOnce([mark(0)] as never).mockResolvedValueOnce([mark(0.8)] as never);
        const checked = await admin('POST', '/api/photos', restore);
        expect(checked.statusCode, checked.body).toBe(200);
        expect(checked.json().faces).toEqual({ checked: 1, drifted: [{ x: 0.5, y: 0.4, radius: 0.2, distance: 0.8, kind: 'changed' }] });
        inspect.mockRejectedValue(new Error('worker crashed'));
        const failed = await admin('POST', '/api/photos/jobs', restore);
        expect(failed.statusCode).toBe(202);
        let done;
        for (let i = 0; i < 100 && done?.status !== 'done'; i++) {
          await new Promise((resolve) => setTimeout(resolve, 50));
          done = (await admin('GET', `/api/photos/jobs/${failed.json().id}`)).json();
        }
        expect(done.status).toBe('done');
        expect(done.result).not.toHaveProperty('faces');
      } finally {
        inspect.mockRestore();
        transport.mockRestore();
      }
    });

    it('judges faces of a later enhancement against the first saved version, not the latest one', async () => {
      const transport = await setup();
      const inspect = vi.spyOn(FaceDetector.prototype, 'inspect').mockResolvedValue([]);
      try {
        const original = await sharp(scene).metadata();
        const first = await admin('POST', '/api/photos', restore);
        expect((await admin('POST', `/api/photos/${first.json().id}/save`)).statusCode).toBe(200);
        const current = await sharp(path.join(dataDir, 'files', edit.path)).metadata();
        expect(current.width).not.toBe(original.width);
        inspect.mockClear();
        expect((await admin('POST', '/api/photos', restore)).statusCode).toBe(200);
        const [baseline] = inspect.mock.calls[0]! as unknown as [sharp.Sharp];
        expect((await baseline.metadata()).width).toBe(original.width);
      } finally {
        inspect.mockRestore();
        transport.mockRestore();
      }
    });

    it('rejects repairs that cannot work and redoes the photo from the first version with faces locked', async () => {
      const transport = await setup();
      const inspect = vi.spyOn(FaceDetector.prototype, 'inspect').mockResolvedValue([]);
      try {
        const first = await admin('POST', '/api/photos', restore);
        expect((await admin('POST', `/api/photos/${first.json().id}/save`)).statusCode).toBe(200);
        const versions = (await admin('GET', `/api/versions?path=${edit.path}`)).json().versions;
        const repairFrom = versions[0].id as string;
        const calls = transport.mock.calls.length;
        for (const body of [{ ...edit, repairFrom }, { ...restore, action: 'fix', repairFrom }, { ...restore, repairFrom: '' }, { ...restore, repairFrom: 5 }]) {
          expect((await admin('POST', '/api/photos', body)).statusCode, JSON.stringify(body)).toBe(400);
          expect((await admin('POST', '/api/photos/jobs', body)).statusCode).toBe(400);
        }
        const unknown = await admin('POST', '/api/photos', { ...restore, repairFrom: 'nope' });
        expect(unknown.statusCode).toBe(404);
        expect(transport.mock.calls.length).toBe(calls);

        const repaired = await admin('POST', '/api/photos', { ...restore, repairFrom, instructions: 'Warmer tones' });
        expect(repaired.statusCode, repaired.body).toBe(200);
        const form = transport.mock.calls.at(-1)![1]!.body as FormData;
        expect(form.getAll('image')).toHaveLength(1);
        expect(form.getAll('image[]')).toHaveLength(0);
        expect(form.get('prompt')).toContain('Warmer tones');
        expect(form.get('prompt')).toContain('FACES ARE LOCKED');
        expect(repaired.json()).toMatchObject({ faces: { checked: 0, drifted: [] } });
        const saved = await admin('POST', `/api/photos/${repaired.json().id}/save`);
        expect(saved.statusCode).toBe(200);
        expect((await admin('GET', `/api/versions?path=${edit.path}`)).json().versions.length).toBe(versions.length + 1);
        expect(JSON.stringify((await admin('GET', `/api/versions?path=${edit.path}`)).json())).toContain('Face repair');
      } finally {
        inspect.mockRestore();
        transport.mockRestore();
      }
    });

    it('sends other photos of a tagged person as references unless switched off or skipped', async () => {
      const transport = await setup();
      const texture = Buffer.alloc(400 * 400 * 3);
      for (let i = 0; i < texture.length; i++) texture[i] = (i * 2654435761) >>> 24;
      await uploadAdmin('', 'other.jpg', await sharp(texture, { raw: { width: 400, height: 400, channels: 3 } }).jpeg({ quality: 95 }).toBuffer());
      const crop = await sharp(scene).resize(64, 64).webp().toBuffer();
      const spot = { x: 0.5, y: 0.5, radius: 0.2 };
      const run = vi.spyOn(FaceDetector.prototype, 'run').mockImplementation(async () => [{ descriptor: new Float32Array(128), crop, ...spot }]);
      const inspect = vi.spyOn(FaceDetector.prototype, 'inspect').mockResolvedValue([{ descriptor: new Float32Array(128), ...spot }] as never);
      try {
        expect((await admin('POST', '/api/photos/people', { action: 'scan' })).statusCode).toBe(200);
        let faces: { id: string; path: string }[] = [];
        await vi.waitFor(async () => {
          faces = (await admin('GET', '/api/photos/people')).json().faces;
          expect(faces).toHaveLength(2);
        });
        const [target, other] = [faces.find((f) => f.path === edit.path)!, faces.find((f) => f.path === 'other.jpg')!];
        expect((await admin('POST', '/api/photos/people', { action: 'create', face: target.id, name: 'Ash' })).statusCode).toBe(200);
        const person = (await admin('GET', '/api/photos/people')).json().people[0].id;
        expect((await admin('POST', '/api/photos/people', { action: 'assign', face: other.id, person })).statusCode).toBe(200);

        const sent = async (extra: object = {}) => {
          const response = await admin('POST', '/api/photos', { ...restore, ...extra });
          expect(response.statusCode, response.body).toBe(200);
          const form = transport.mock.calls.at(-1)![1]!.body as FormData;
          return { form, body: response.json() };
        };
        const withShots = await sent();
        expect(withShots.form.getAll('image[]')).toHaveLength(2);
        expect(withShots.form.get('prompt')).toContain('REFERENCE PHOTOS');
        expect(withShots.form.get('prompt')).not.toContain('Ash');
        expect(withShots.body.faceHelp).toMatchObject({ people: 1, shots: 1 });

        const plan = (await admin('GET', `/api/photos/face-plan?path=${edit.path}`)).json();
        expect(plan.people).toMatchObject([{ id: person, name: 'Ash', shots: [{ face: other.id, level: 'sharp' }] }]);
        expect(JSON.stringify(plan)).not.toContain('"jpeg"');

        const off = await sent({ faceRefs: false });
        expect(off.form.getAll('image[]')).toHaveLength(0);
        expect(off.body).not.toHaveProperty('faceHelp');
        expect((await admin('POST', '/api/photos', { ...restore, faceRefs: 'yes' })).statusCode).toBe(400);

        expect((await admin('POST', '/api/photos/face-ref', { face: other.id, pref: 'ban' })).statusCode).toBe(200);
        expect((await sent()).form.getAll('image[]')).toHaveLength(0);
        expect((await admin('POST', '/api/photos/face-ref', { face: other.id, pref: 'maybe' })).statusCode).toBe(400);
        expect((await admin('POST', '/api/photos/face-ref', { face: other.id, pref: 'pin' })).statusCode).toBe(200);
        expect((await sent()).form.getAll('image[]')).toHaveLength(2);
      } finally {
        run.mockRestore();
        inspect.mockRestore();
        transport.mockRestore();
      }
    });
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
    // Going back cuts the history off: nothing new is saved and the newer copies are gone at once.
    expect((await admin('GET', '/api/versions?path=note.txt')).json().versions).toHaveLength(0);
    expect(fs.readdirSync(path.join(dataDir, 'versions'))).toEqual([]);
  });

  it('going back to a middle copy keeps only the older ones', async () => {
    await enroll();
    await putFile('', 'note.txt', 'one');
    await putFile('', 'note.txt', 'two', 'replace');
    await putFile('', 'note.txt', 'three', 'replace');
    await putFile('', 'note.txt', 'four', 'replace');
    const list = (await admin('GET', '/api/versions?path=note.txt')).json().versions as { id: string }[];
    expect(list).toHaveLength(3);
    const two = list[1]!;
    expect((await admin('GET', `/api/versions/download?path=note.txt&id=${two.id}`)).body).toBe('two');
    expect((await admin('POST', '/api/versions/restore', { path: 'note.txt', id: two.id })).statusCode).toBe(200);
    expect(fs.readFileSync(path.join(dataDir, 'files', 'note.txt'), 'utf8')).toBe('two');
    const left = (await admin('GET', '/api/versions?path=note.txt')).json().versions as { id: string }[];
    expect(left).toHaveLength(1);
    expect((await admin('GET', `/api/versions/download?path=note.txt&id=${left[0]!.id}`)).body).toBe('one');
    expect(fs.readdirSync(path.join(dataDir, 'versions'))).toEqual([left[0]!.id]);
  });

  it('tidy removes copies a go-back left behind', async () => {
    await enroll();
    await putFile('', 'note.txt', 'one');
    await putFile('', 'note.txt', 'two', 'replace');
    await app.close();
    const dbFile = path.join(dataDir, 'db.json');
    const db = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    db.versions[0].orphaned = true;
    fs.writeFileSync(dbFile, JSON.stringify(db));
    await start();
    await vi.waitFor(() => expect(fs.readdirSync(path.join(dataDir, 'versions'))).toEqual([]));
    expect((await admin('GET', '/api/versions?path=note.txt')).json().versions).toHaveLength(0);
  });

  it('keeps earlier copies with a deleted file, so a new file with the same name starts fresh', async () => {
    await enroll();
    await putFile('', 'note.txt', 'one');
    await putFile('', 'note.txt', 'two', 'replace');
    await putFile('', 'note.txt', 'three', 'replace');
    const versionFiles = () => fs.readdirSync(path.join(dataDir, 'versions'));
    expect(versionFiles()).toHaveLength(2);

    await admin('DELETE', '/api/files?path=note.txt');
    const item = (await admin('GET', '/api/trash')).json().items[0];
    expect(item.versions).toBe(2);

    // A new file with the same name has no history, and its own copies stay separate.
    await putFile('', 'note.txt', 'fresh');
    expect((await admin('GET', '/api/versions?path=note.txt')).json().versions).toHaveLength(0);
    await putFile('', 'note.txt', 'fresher', 'replace');
    expect((await admin('GET', '/api/versions?path=note.txt')).json().versions).toHaveLength(1);
    expect((await admin('GET', '/api/trash')).json().items[0].versions).toBe(2);

    const listed = (await admin('GET', `/api/trash/${item.id}/versions`)).json().versions as { id: string }[];
    expect(listed).toHaveLength(2);
    expect((await admin('GET', `/api/trash/${item.id}/versions/download?version=${listed[0]!.id}`)).body).toBe('two');

    // Putting it back lands under a new name; its history comes along.
    const back = (await admin('POST', `/api/trash/${item.id}/restore`)).json().path as string;
    expect(back).not.toBe('note.txt');
    expect((await admin('GET', `/api/versions?path=${encodeURIComponent(back)}`)).json().versions).toHaveLength(2);
    expect((await admin('GET', '/api/versions?path=note.txt')).json().versions).toHaveLength(1);
    expect(versionFiles()).toHaveLength(3);
  });

  it('puts back an older copy from Trash, and drops history only when the item is deleted forever', async () => {
    await enroll();
    await putFile('', 'note.txt', 'one');
    await putFile('', 'note.txt', 'two', 'replace');
    await putFile('', 'note.txt', 'three', 'replace');
    await admin('DELETE', '/api/files?path=note.txt');
    const item = (await admin('GET', '/api/trash')).json().items[0];
    const copies = (await admin('GET', `/api/trash/${item.id}/versions`)).json().versions as { id: string }[];
    const oldest = copies.at(-1)!;

    expect((await admin('POST', `/api/trash/${item.id}/restore`, { version: 'nope' })).statusCode).toBe(404);
    expect((await admin('GET', '/api/trash')).json().items).toHaveLength(1);
    const back = (await admin('POST', `/api/trash/${item.id}/restore`, { version: oldest.id })).json().path as string;
    expect(fs.readFileSync(path.join(dataDir, 'files', back), 'utf8')).toBe('one');
    expect((await admin('GET', `/api/versions?path=${encodeURIComponent(back)}`)).json().versions).toHaveLength(0);

    await admin('DELETE', `/api/files?path=${encodeURIComponent(back)}`);
    await putFile('', 'note.txt', 'other');
    const gone = (await admin('GET', '/api/trash')).json().items[0].id;
    expect((await admin('DELETE', `/api/trash/${gone}`)).statusCode).toBe(200);
    expect(fs.readdirSync(path.join(dataDir, 'versions'))).toEqual([]);
  });

  it('tidies the versions folder when the app starts', async () => {
    await enroll();
    await putFile('', 'note.txt', 'one');
    await putFile('', 'note.txt', 'two', 'replace');
    await admin('DELETE', '/api/files?path=note.txt');
    await putFile('', 'keep.txt', 'a');
    await putFile('', 'keep.txt', 'b', 'replace');
    await app.close();

    // Older installs kept history by name only, and bytes can go missing.
    const dbFile = path.join(dataDir, 'db.json');
    const db = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    for (const v of db.versions) delete v.trashId;
    fs.writeFileSync(dbFile, JSON.stringify(db));
    const keep = db.versions.find((v: { path: string }) => v.path === 'keep.txt');
    fs.rmSync(path.join(dataDir, 'versions', keep.id));
    await start();

    await vi.waitFor(async () => {
      const trash = (await admin('GET', '/api/trash')).json();
      expect(trash.items[0].versions).toBe(1);
      expect((await admin('GET', '/api/files')).json().entries.find((e: { name: string }) => e.name === 'keep.txt').versions).toBeUndefined();
    });
  });

  it('scans the versions folder on request and removes copies whose file is gone', async () => {
    await enroll();
    await putFile('', 'gone.txt', 'one');
    await putFile('', 'gone.txt', 'two', 'replace');
    await putFile('', 'stays.txt', 'a');
    await putFile('', 'stays.txt', 'b', 'replace');
    const versionsDir = path.join(dataDir, 'versions');
    fs.writeFileSync(path.join(versionsDir, 'stray'), 'xxxx');
    // Removed outside the app, so it never went through Trash.
    fs.rmSync(path.join(dataDir, 'files', 'gone.txt'));
    // Unrecorded copies are only trusted as leftovers once they are over an hour old.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 2 * 3600 * 1000 });
    try {
      const preview = (await admin('POST', '/api/versions/cleanup', { dryRun: true })).json();
      expect(preview).toMatchObject({ records: 1, strays: 1, bytes: 7 });
      expect(fs.readdirSync(versionsDir)).toHaveLength(3);

      expect((await admin('POST', '/api/versions/cleanup', { dryRun: false })).json()).toMatchObject({ records: 1, strays: 1 });
      expect(fs.readdirSync(versionsDir)).toHaveLength(1);
      expect((await admin('GET', '/api/versions?path=stays.txt')).json().versions).toHaveLength(1);
      expect((await admin('POST', '/api/versions/cleanup', {})).json()).toMatchObject({ records: 0, strays: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not save a copy when a replacing upload carries the same bytes, and cleans up older ones that match', async () => {
    await enroll();
    await putFile('', 'same.txt', 'hello');
    const again = await putFile('', 'same.txt', 'hello', 'replace');
    expect(again).toMatchObject({ skipped: true });
    expect((await admin('GET', '/api/versions?path=same.txt')).json().versions).toHaveLength(0);

    // A copy saved before that rule existed: the file later went back to the same bytes.
    await putFile('', 'old.txt', 'one');
    await putFile('', 'old.txt', 'two', 'replace');
    await putFile('', 'keep.txt', 'a');
    await putFile('', 'keep.txt', 'b', 'replace');
    expect((await admin('POST', '/api/versions/cleanup', { dryRun: true })).json()).toMatchObject({ records: 0, kept: 2 });

    fs.writeFileSync(path.join(dataDir, 'files', 'old.txt'), 'one');
    expect((await admin('POST', '/api/versions/cleanup', { dryRun: true })).json()).toMatchObject({ records: 1, kept: 1, reasons: { same: 1 } });
    expect((await admin('POST', '/api/versions/cleanup', { dryRun: false })).json()).toMatchObject({ records: 1 });
    expect((await admin('GET', '/api/versions?path=old.txt')).json().versions).toHaveLength(0);
    expect((await admin('GET', '/api/versions?path=keep.txt')).json().versions).toHaveLength(1);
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

    const peek = await admin('GET', '/api/peek?path=Docs/a.txt');
    expect(peek.headers['referrer-policy']).toBe('no-referrer');
    expect(peek.headers['content-security-policy']).toContain("img-src 'self' data: https://tile.openstreetmap.org;");
    const text = peek.json();
    expect(text.kind).toBe('text');
    expect(text.text).toBe('hello there world');
    const folder = (await admin('GET', '/api/peek?path=Docs')).json();
    expect(JSON.stringify(folder)).toContain('a.txt');
    expect((await admin('GET', '/api/peek?path=../x')).statusCode).toBeGreaterThanOrEqual(400);

    const png = await admin('GET', '/api/image?path=Docs/pic.png');
    expect(png.statusCode).toBe(200);
    expect(String(png.headers['content-security-policy'])).toContain('sandbox');
    expect(String(png.headers['content-security-policy'])).not.toContain('tile.openstreetmap.org');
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

  it('persists just the selected profile options per login and allows deleting them', async () => {
    await enroll();
    const member = cookieOf((await redeem((await invite('Sam')).token)).done);
    const url = '/api/photos/profiles';
    const profile = { name: 'Lake trips', background: 'after', extras: ['family', 'vacation'], upscale: 4 };
    const result = (await admin('POST', url, { ...profile, service: 'openai', instructions: 'private' })).json();
    expect(result.profiles).toEqual([{ ...profile, id: result.id }]);
    expect((await admin('POST', url, profile)).statusCode).toBe(409);
    expect((await admin('POST', url, { ...profile, name: 'Other', extras: ['unknown'] })).statusCode).toBe(400);
    expect((await as(member, 'GET', url)).json().profiles).toEqual([]);
    expect((await as(member, 'DELETE', `${url}/${result.id}`)).statusCode).toBe(404);
    await app.close();
    await start();
    expect((await admin('GET', url)).json().profiles).toEqual(result.profiles);
    expect((await admin('DELETE', `${url}/${result.id}`)).json().profiles).toEqual([]);
  });

  it('recovers four faces in a tall group photo and locates older matches without changing reviews', async () => {
    await enroll();
    const sample = path.resolve('node_modules', '@vladmandic', 'face-api', 'demo', 'sample4.jpg');
    const square = await sharp(sample).resize(720, 720, { fit: 'contain', background: '#aaa' }).png().toBuffer();
    const portrait = await sharp(square).extend({ bottom: 560, background: '#aaa' }).png().toBuffer();
    await uploadAdmin('', 'group.png', portrait);
    // Simulate the encoded size of a large upscaled PNG without a huge fixture.
    fs.truncateSync(path.join(dataDir, 'files', 'group.png'), 97 * 1024 * 1024);
    const preview = await admin('GET', '/api/image?path=group.png&thumb=gallery');
    expect(await sharp(preview.rawPayload).metadata()).toMatchObject({ width: 360, height: 640, format: 'webp' });
    const url = '/api/photos/people';
    expect((await admin('POST', url, { action: 'scan', path: 'group.png' })).statusCode).toBe(200);
    const waitForFaces = () => vi.waitFor(async () => {
      const result = (await admin('GET', `${url}?path=group.png`)).json();
      expect(result.scanning).toBe(false);
      expect(result.faces).toHaveLength(4);
      return result.faces;
    }, { timeout: 12000, interval: 200 });
    const [first, second] = await waitForFaces();
    await admin('POST', url, { action: 'create', face: first.id, name: 'Oak' });
    await admin('POST', url, { action: 'ignore', face: second.id });
    const saved = await waitForFaces();
    const person = saved[0].person;
    const positions = async () => (await admin('GET', `${url}?filter=photos&people=${person}`)).json().photos[0].positions;
    const before = await positions();
    expect(before).toHaveLength(1);
    expect(before[0].person).toBe(person);
    expect(before[0].x).toBeGreaterThan(0);
    expect(before[0].x).toBeLessThan(1);
    expect(before[0].y).toBeGreaterThan(0);
    expect(before[0].y).toBeLessThan(720 / 1280);
    expect(before[0].radius).toBeGreaterThan(0);
    await app.close();
    const old = new DatabaseSync(path.join(dataDir, 'people.sqlite'));
    old.exec('DROP TABLE face_positions');
    old.close();
    await start();
    expect(await waitForFaces()).toEqual(saved);
    expect(await positions()).toEqual(before);
  }, 30000);

  it('groups confirmed photos by person, keeps shared photos unique and manages covers and duplicates privately', async () => {
    await enroll();
    const member = cookieOf((await redeem((await invite('Guest')).token)).done);
    const url = '/api/photos/people';
    const list = async (query = '') => (await admin('GET', url + query)).json();
    const change = async (body: object, status = 200) => {
      const response = await admin('POST', url, body);
      expect(response.statusCode, response.body).toBe(status);
    };
    const gallery = (ids: string[] = []) => list(`?filter=photos&people=${ids.join(',')}`);
    const image = await sharp({ create: { width: 100, height: 80, channels: 3, background: 'blue' } }).jpeg().toBuffer();
    const crop = await sharp(image).webp().toBuffer();
    const detector = vi.spyOn(FaceDetector.prototype, 'run').mockImplementation(async (_, rel) =>
      Array.from({ length: rel === 'pair.jpg' ? 3 : 1 }, (_, i) => ({
        descriptor: new Float32Array(128), crop, x: 0.2 + i * 0.3, y: 0.4, radius: 0.1,
      })));
    try {
      await uploadAdmin('', 'pair.jpg', image);
      await uploadAdmin('', 'solo.jpg', image);
      await change({ action: 'scan' });
      await vi.waitFor(async () => expect((await list()).faces).toHaveLength(4));
    } finally {
      detector.mockRestore();
    }
    const [one, two, other, solo] = (await list()).faces;
    await change({ action: 'create', face: one.id, name: 'Ash' });
    const ash = (await list()).people[0].id;
    expect((await gallery()).photos).toHaveLength(1);
    await change({ action: 'create', face: two.id, name: 'Birch' });
    const birch = (await list()).people[1].id;
    await change({ action: 'assign', face: solo.id, person: ash });
    await change({ action: 'assign', face: other.id, person: ash });
    expect((await list()).recent).toEqual([ash, birch]);
    expect((await gallery()).total).toBe(2);
    expect((await gallery()).photos[0].positions).toEqual([]);
    const single = (await gallery([ash])).photos;
    expect(single).toHaveLength(2);
    expect(single[0].positions.map((p: { person: string }) => p.person)).toEqual([ash, ash]);
    const together = (await gallery([ash, birch])).photos;
    expect(together).toMatchObject([{ path: 'pair.jpg' }]);
    expect(together[0].people.sort()).toEqual([ash, birch].sort());
    expect(together[0].positions.map((p: { x: number }) => p.x).sort()).toEqual([0.2, 0.5, 0.8]);
    expect(together[0].positions.map((p: { person: string }) => p.person).sort()).toEqual([ash, ash, birch].sort());
    expect((await as(member, 'GET', `${url}?filter=photos`)).json().photos).toEqual([]);
    await change({ action: 'rename', person: ash, name: 'Invalid', face: two.id }, 400);
    await change({ action: 'rename', person: ash, name: 'Aster', face: solo.id });
    await change({ action: 'merge', person: ash, target: ash }, 400);
    await change({ action: 'merge', person: ash, target: 'missing' }, 404);
    await change({ action: 'merge', person: birch, target: ash });
    expect((await list()).recent).toEqual([ash]);
    expect((await list()).people).toEqual([{ id: ash, name: 'Aster', cover: solo.id, photos: 2 }]);
    expect((await gallery()).photos[0].people).toEqual([ash]);
    expect((await gallery([ash])).photos[0].positions.map((p: { person: string }) => p.person)).toEqual([ash, ash, ash]);
    await change({ action: 'reset', face: solo.id });
    expect((await list()).people[0].cover).not.toBe(solo.id);
    await change({ action: 'forget', person: ash, disposition: 'delete' }, 400);
    await change({ action: 'forget', person: ash, disposition: 'ignore' });
    expect((await gallery()).counts).toMatchObject({ photos: 0, ignored: 3, unknown: 1 });
    expect((await admin('GET', '/api/image?path=pair.jpg')).rawPayload).toEqual(image);
  });

  it('starts with people only and counts connections across the entire shared gallery', async () => {
    await enroll();
    const url = '/api/photos/people';
    const list = async (filter: string) => (await admin('GET', `${url}?filter=${filter}`)).json();
    const image = await sharp({ create: { width: 80, height: 80, channels: 3, background: 'blue' } }).png().toBuffer();
    const detector = vi.spyOn(FaceDetector.prototype, 'run').mockImplementation(async (_, rel) =>
      Array.from({ length: rel === 'review.png' ? 1 : 2 }, () => ({
        descriptor: new Float32Array(128), crop: image, x: 0.5, y: 0.5, radius: 0.1,
      })));
    try {
      for (const name of ['ab.png', 'ac.png', 'review.png']) fs.writeFileSync(path.join(dataDir, 'files', name), image);
      await admin('POST', url, { action: 'scan' });
      await vi.waitFor(async () => expect((await list('unknown')).faces).toHaveLength(5));
      const [one, two, other, three] = (await list('unknown')).faces;
      for (const [face, name] of [[one, 'Ash'], [two, 'Birch'], [three, 'Cedar']]) {
        expect((await admin('POST', url, { action: 'create', face: face.id, name })).statusCode).toBe(200);
      }
      const [ash, birch] = (await list('overview')).people;
      expect((await admin('POST', url, { action: 'assign', face: other.id, person: ash.id })).statusCode).toBe(200);
      const overview = await list('overview');
      expect(overview).toMatchObject({ faces: [], more: false, counts: { unknown: 1 } });
      expect(overview).not.toHaveProperty('photos');
      const later = await list(`photos&people=${ash.id}&offset=1`);
      expect(later.photos).toMatchObject([{ path: 'ac.png' }]);
      expect(later.people).toMatchObject([{ together: 2 }, { together: 1 }, { together: 1 }]);
      const pair = await list(`photos&people=${ash.id},${birch.id}`);
      expect(pair.people).toMatchObject([{ together: 1 }, { together: 1 }, { together: 0 }]);
    } finally {
      detector.mockRestore();
    }
  });

  it('shows only the last 25 ignored faces by decision order, including bulk removals and re-ignores', async () => {
    await enroll();
    const url = '/api/photos/people';
    const list = async (filter: string) => (await admin('GET', `${url}?filter=${filter}`)).json();
    const change = async (input: object) => expect((await admin('POST', url, input)).statusCode).toBe(200);
    const image = await sharp({ create: { width: 80, height: 80, channels: 3, background: 'green' } }).png().toBuffer();
    const detector = vi.spyOn(FaceDetector.prototype, 'run').mockResolvedValue(Array.from({ length: 27 }, () => ({
      descriptor: new Float32Array(128), crop: image, x: 0.5, y: 0.5, radius: 0.1,
    })));
    try {
      await uploadAdmin('', 'crowd.png', image);
      await change({ action: 'scan' });
      await vi.waitFor(async () => expect((await list('unknown')).faces).toHaveLength(27));
    } finally {
      detector.mockRestore();
    }
    const ids = (await list('unknown')).faces.map((face: { id: string }) => face.id);
    const last = ids.pop();
    for (const face of ids) await change({ action: 'ignore', face });
    await change({ action: 'create', face: last, name: 'Ash' });
    await change({ action: 'forget', person: (await list('overview')).people[0].id, disposition: 'ignore' });
    const ignored = await list('ignored');
    expect(ignored).toMatchObject({ counts: { ignored: 27 }, more: false });
    expect(ignored.faces.map((face: { id: string }) => face.id)).toEqual([last, ...ids.slice(-24).reverse()]);
    await change({ action: 'reset', face: ids[0] });
    await change({ action: 'ignore', face: ids[0] });
    expect((await list('ignored')).faces[0].id).toBe(ids[0]);
    expect((await admin('GET', `${url}?path=crowd.png`)).json().faces).toHaveLength(27);
  });

  it('keeps manual circles on missed faces without inventing matches or duplicating tags', async () => {
    await enroll();
    const url = '/api/photos/people';
    const list = async (query: string) => (await admin('GET', `${url}?${query}`)).json();
    const photo = () => list('path=portrait.png');
    const image = await sharp({ create: { width: 240, height: 480, channels: 3, background: 'blue' } }).png().toBuffer();
    await uploadAdmin('', 'portrait.png', image);
    const mark = { x: 0.3, y: 0.25, radius: 0.15 };
    const payload = { action: 'mark', path: 'portrait.png', rev: (await photo()).rev, mark };
    const add = (options: object) => admin('POST', url, { ...payload, ...options });
    expect((await add({ mark: { ...mark, x: 1.2 }, name: 'Lee' })).statusCode).toBe(400);
    expect((await add({ rev: 'stale', name: 'Lee' })).statusCode).toBe(409);
    const first = await add({ name: 'Lee' });
    expect(first.json()).toMatchObject({ ok: true, suggestions: false });
    const { faces, people } = await photo();
    expect(faces).toHaveLength(1);
    const person = people[0].id;
    expect((await add({ name: 'Duplicate' })).statusCode).toBe(409);
    expect((await photo()).people).toHaveLength(1);
    expect((await add({ person, mark: { ...mark, y: 0.8 } })).statusCode).toBe(200);
    await admin('POST', url, { action: 'scan', path: 'portrait.png' });
    await vi.waitFor(async () => expect((await photo()).scanning).toBe(false), { timeout: 12000, interval: 200 });
    const gallery = await list(`filter=photos&people=${person}`);
    expect(gallery.photos).toHaveLength(1);
    expect(gallery.photos[0].positions).toEqual(expect.arrayContaining([{ person, ...mark }, { person, ...mark, y: 0.8 }]));
    expect((await admin('GET', '/api/image?path=portrait.png')).rawPayload).toEqual(image);
    await admin('POST', url, { action: 'reset', face: faces[0].id });
    expect((await list('filter=unknown')).faces[0]).not.toHaveProperty('suggested');
  }, 25000);

  it('uses a reliable manual face for suggestions, keeps the exact circle on rescan and avoids a second copy', async () => {
    await enroll();
    const sample = fs.readFileSync(path.resolve('node_modules', '@vladmandic', 'face-api', 'demo', 'sample1.jpg'));
    const url = '/api/photos/people';
    const list = async (query: string) => (await admin('GET', `${url}?${query}`)).json();
    const scan = async () => {
      await admin('POST', url, { action: 'scan' });
      await vi.waitFor(async () => expect((await list('filter=overview')).scanning).toBe(false), { timeout: 12000, interval: 200 });
    };
    await uploadAdmin('', 'first.jpg', sample);
    await scan();
    const before = await list('path=first.jpg');
    const mark = { x: 0.26, y: 0.37, radius: 0.08 };
    const added = await admin('POST', url, { action: 'mark', path: 'first.jpg', rev: before.rev, mark, name: 'Ash' });
    expect(added.json()).toMatchObject({ ok: true, suggestions: true });
    await uploadAdmin('', 'second.jpg', sample);
    await scan();
    const after = await list('path=first.jpg');
    expect(after.faces).toHaveLength(before.faces.length);
    const person = after.people[0].id;
    expect((await list(`filter=photos&people=${person}`)).photos[0].positions).toEqual([{ person, ...mark }]);
    expect((await list('path=second.jpg')).faces).toContainEqual(expect.objectContaining({ suggested: person, person: null }));
  }, 30000);

  it('scans existing and new photos locally, suggests but never assigns, and isolates people by login', async () => {
    await enroll();
    const member = cookieOf((await redeem((await invite('Sam')).token)).done);
    const url = '/api/photos/people';
    const sample = fs.readFileSync(path.resolve('node_modules', '@vladmandic', 'face-api', 'demo', 'sample1.jpg'));
    await app.close();
    fs.writeFileSync(path.join(dataDir, 'files', 'first.jpg'), sample);
    await start();
    const list = async (query = '') => (await admin('GET', url + query)).json();
    const scan = async () => vi.waitFor(async () => {
      const result = await list();
      expect(result.scanning).toBe(false);
      expect(result.failed).toBe(0);
    }, { timeout: 12000, interval: 200 });
    await scan();
    const first = (await list()).faces[0];
    expect(first.path).toBe('first.jpg');
    expect(first).not.toHaveProperty('descriptor');
    expect((await admin('GET', `${url}/${first.id}`)).headers['content-type']).toBe('image/webp');
    expect((await admin('POST', url, { action: 'create', face: first.id, name: 'Evergreen' })).statusCode).toBe(200);
    const person = (await list()).people[0];
    expect((await as(member, 'GET', url)).json().people).toEqual([]);
    expect((await as(member, 'GET', `${url}/${first.id}`)).statusCode).toBe(404);
    expect((await as(member, 'POST', url, { action: 'ignore', face: first.id })).statusCode).toBe(404);
    expect((await admin('GET', url, undefined, { cookie: '' })).statusCode).toBe(401);
    await uploadAdmin('', 'second.jpg', sample);
    await scan();
    const suggested = (await list('?path=second.jpg')).faces.find((f: { suggested?: string }) => f.suggested === person.id);
    expect(suggested.person).toBeNull();
    const face = suggested.id;
    await admin('POST', url, { action: 'ignore', face });
    expect((await list('?filter=ignored')).faces[0].id).toBe(face);
    const unknown = (await list()).faces;
    expect((await admin('POST', url, { action: 'scan', path: '../first.jpg' })).statusCode).toBe(400);
    expect((await admin('POST', url, { action: 'scan', path: 'second.jpg' })).statusCode).toBe(200);
    await scan();
    const refreshed = (await list()).faces;
    expect(refreshed).toHaveLength(unknown.length);
    for (const old of unknown) expect(refreshed.some((f: { id: string }) => f.id === old.id)).toBe(old.path === 'first.jpg');
    expect((await admin('POST', url, { action: 'scan' })).statusCode).toBe(200);
    await scan();
    expect((await list('?filter=ignored')).faces[0].id).toBe(face);
    expect((await list(`?filter=${person.id}`)).faces[0].id).toBe(first.id);
    await admin('POST', url, { action: 'reset', face });
    await admin('POST', url, { action: 'assign', face, person: person.id });
    expect((await list()).people[0].photos).toBe(2);
    await admin('POST', url, { action: 'rename', person: person.id, name: 'Thistle' });
    expect((await admin('GET', '/api/search?q=Thistle')).json().hits).toHaveLength(2);
    const draft = (await admin('POST', '/api/photos', { path: 'first.jpg', service: 'local', action: 'fix', model: 'auto' })).json();
    expect((await admin('POST', `/api/photos/${draft.id}/save`)).statusCode).toBe(200);
    await app.close();
    await start();
    await scan();
    expect((await list()).people[0]).toMatchObject({ name: 'Thistle', photos: 2 });
    await admin('POST', url, { action: 'forget', person: person.id });
    expect((await list()).people).toEqual([]);
    expect((await list()).faces).toEqual(expect.arrayContaining([expect.objectContaining({ id: face, person: null, ignored: false })]));
    expect((await admin('GET', '/api/search?q=Thistle')).json().hits).toHaveLength(0);
  }, 35000);

  it('lets members edit their own pictures but keeps preview and save rights private', async () => {
    await enroll();
    const member = cookieOf((await redeem((await invite('Sam')).token)).done);
    const original = cookie;
    cookie = member;
    await uploadAdmin('', 'photo.png', await sharp({ create: { width: 8, height: 8, channels: 3, background: '#234' } }).png().toBuffer());
    cookie = original;
    const draft = await as(member, 'POST', '/api/photos', { path: 'photo.png', service: 'local', action: 'fix', model: 'auto' });
    expect(draft.statusCode, draft.body).toBe(200);
    const url = `/api/photos/${draft.json().id}`;
    expect((await admin('GET', url)).statusCode).toBe(404);
    expect((await admin('POST', `${url}/save`)).statusCode).toBe(404);
    const job = await as(member, 'POST', '/api/photos/jobs', { path: 'photo.png', service: 'local', action: 'fix', model: 'auto' });
    expect(job.statusCode).toBe(202);
    expect((await admin('GET', `/api/photos/jobs/${job.json().id}`)).statusCode).toBe(404);
    await vi.waitFor(async () => {
      expect((await as(member, 'GET', `/api/photos/jobs/${job.json().id}`)).json().status).toBe('done');
    }, { timeout: 10000, interval: 50 });
    expect((await as(member, 'POST', `${url}/save`)).statusCode).toBe(409);
    const { versions } = (await as(member, 'GET', '/api/versions?path=photo.png')).json();
    expect(versions).toHaveLength(1);
    const archived = `/api/image?path=photo.png&version=${versions[0].id}`;
    expect((await as(member, 'GET', archived)).statusCode).toBe(200);
    await uploadAdmin('', 'photo.png', await sharp({ create: { width: 8, height: 8, channels: 3, background: '#fff' } }).png().toBuffer());
    expect((await admin('GET', archived)).statusCode).toBe(404);
  });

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

