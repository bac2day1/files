import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const execFileMock = vi.fn();

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile: (...args: unknown[]) => execFileMock(...args),
  };
});

import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { totp } from '../src/totp.js';

const ADMIN = 'files.test';
const CONTENT = 'view.test';

let app: FastifyInstance;
let dataDir: string;
let setupKey = '';
let cookie = '';

async function start() {
  const config = loadConfig(
    { ADMIN_ORIGIN: `https://${ADMIN}`, CONTENT_ORIGIN: `https://${CONTENT}`, DATA_DIR: dataDir },
    { minFreeBytes: 0, geoLookup: false },
  );
  app = await buildApp(config, {
    log: (m) => {
      const hit = /setup key: (\S+)/.exec(m);
      if (hit) setupKey = hit[1]!;
    },
  });
}

const admin = (method: string, url: string, body?: unknown) =>
  app.inject({
    method: method as 'GET',
    url,
    headers: { host: ADMIN, origin: `https://${ADMIN}`, ...(cookie ? { cookie } : {}) },
    payload: body === undefined ? undefined : (body as object),
  });

async function enroll() {
  const begin = await admin('POST', '/api/setup/begin', { setupKey });
  const { secret } = begin.json();
  const confirm = await admin('POST', '/api/setup/confirm', { setupKey, code: totp(secret) });
  cookie = String(confirm.headers['set-cookie']).split(';')[0]!;
}

beforeEach(async () => {
  execFileMock.mockReset();
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swh-thumb-'));
  setupKey = '';
  cookie = '';
  await start();
  await enroll();
});

afterEach(async () => {
  await app.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('video and HTML thumbnails', () => {
  it('generates and caches WebP thumbnails for WebM videos via ffmpeg', async () => {
    const sampleFrame = await sharp({
      create: { width: 320, height: 180, channels: 3, background: { r: 40, g: 120, b: 220 } },
    }).png().toBuffer();

    execFileMock.mockImplementation((_cmd: string, _args: string[], _opts: unknown, cb: (err: Error | null, res: { stdout: Buffer; stderr: Buffer }) => void) => {
      cb(null, { stdout: sampleFrame, stderr: Buffer.alloc(0) });
    });

    fs.writeFileSync(path.join(dataDir, 'files', 'clip.webm'), Buffer.from('fake-webm-bytes'));

    // Plain /api/image without thumb still rejects videos
    expect((await admin('GET', '/api/image?path=clip.webm')).statusCode).toBe(404);

    // First thumb=1 extracts via ffmpeg and returns cached 128px WebP
    const first = await admin('GET', '/api/image?path=clip.webm&thumb=1&v=123');
    expect(first.statusCode).toBe(200);
    expect(first.headers['content-type']).toBe('image/webp');
    expect(first.headers['cache-control']).toBe('private, max-age=86400');
    expect(await sharp(first.rawPayload).metadata()).toMatchObject({ width: 128, height: 72 });
    expect(execFileMock).toHaveBeenCalledTimes(1);

    // Second request hits the previews disk cache without calling ffmpeg again
    const second = await admin('GET', '/api/image?path=clip.webm&thumb=1&v=123');
    expect(second.statusCode).toBe(200);
    expect(execFileMock).toHaveBeenCalledTimes(1);
  });

  it('retries at frame 0 when seeking to 0.1s yields no frame, and returns 404 when ffmpeg is missing', async () => {
    const sampleFrame = await sharp({
      create: { width: 160, height: 160, channels: 3, background: { r: 20, g: 180, b: 90 } },
    }).png().toBuffer();

    execFileMock.mockImplementation((_cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, res?: { stdout: Buffer; stderr: Buffer }) => void) => {
      if (args.includes('-ss')) cb(null, { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) });
      else cb(null, { stdout: sampleFrame, stderr: Buffer.alloc(0) });
    });

    fs.writeFileSync(path.join(dataDir, 'files', 'short.webm'), Buffer.from('tiny-webm'));
    const ok = await admin('GET', '/api/image?path=short.webm&thumb=1');
    expect(ok.statusCode).toBe(200);
    expect(execFileMock).toHaveBeenCalledTimes(2);

    execFileMock.mockReset();
    execFileMock.mockImplementation((_cmd: string, _args: string[], _opts: unknown, cb: (err: NodeJS.ErrnoException) => void) => {
      const err = new Error('spawn ffmpeg ENOENT') as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      cb(err);
    });
    fs.writeFileSync(path.join(dataDir, 'files', 'noffmpeg.webm'), Buffer.from('another-webm'));
    const missing = await admin('GET', '/api/image?path=noffmpeg.webm&thumb=1');
    expect(missing.statusCode).toBe(404);
  });

  it('serves large HTML previews up to 32 MB and caches versioned requests', async () => {
    const bigHtml = Buffer.from(`<!doctype html><h1>Deck</h1><!--${'x'.repeat(3 * 1024 * 1024)}-->`);
    fs.writeFileSync(path.join(dataDir, 'files', 'deck.html'), bigHtml);

    const unversioned = await admin('GET', '/api/html?path=deck.html');
    expect(unversioned.statusCode).toBe(200);
    expect(unversioned.headers['cache-control']).toBe('private, no-store');
    expect(unversioned.headers['x-frame-options']).toBeUndefined();
    expect(String(unversioned.headers['content-security-policy'])).toContain("frame-ancestors 'self'");

    const versioned = await admin('GET', '/api/html?path=deck.html&v=999');
    expect(versioned.statusCode).toBe(200);
    expect(versioned.headers['cache-control']).toBe('private, max-age=86400');
  });
});
