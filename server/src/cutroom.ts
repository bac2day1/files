import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Config } from './config.js';
import { HttpError } from './paths.js';
import { sendFile } from './sendFile.js';

const MAX_BYTES = 300_000_000;
const TTL = 30 * 60_000;
const API = '/api/cutroom/media';
const PUBLIC = '/cutroom/media';

// Inspect box headers only. Never decode, follow references or buffer the video.
async function checkMp4(file: string, size: number) {
  const invalid = new HttpError(415, 'Expected an MP4 with a video track');
  const handle = await fs.promises.open(file, 'r');
  const header = Buffer.alloc(32);
  let remaining = 1024;
  let video = false;
  let media = false;
  async function boxes(start: number, end: number, level: number) {
    for (let pos = start; pos < end;) {
      if (--remaining < 0 || end - pos < 8) throw invalid;
      const length = Math.min(header.length, end - pos);
      if ((await handle.read(header, 0, length, pos)).bytesRead !== length) throw invalid;
      const type = header.toString('latin1', 4, 8);
      const short = header.readUInt32BE();
      const offset = short === 1 ? 16 : 8;
      if (length < offset) throw invalid;
      const bytes = short === 1 ? Number(header.readBigUInt64BE(8)) : short || end - pos;
      if (bytes < offset || bytes > end - pos) throw invalid;
      if (pos === 0) {
        const brand = header.toString('latin1', offset, offset + 4);
        if (type !== 'ftyp' || bytes < offset + 8 || !/^(isom|iso[2-9]|mp4[12]|avc1|M4V |dash|MSNV)$/.test(brand)) throw invalid;
      }
      if (level === 0 && type === 'mdat' && bytes > offset) media = true;
      if (level === 3 && type === 'hdlr' && bytes >= offset + 12 && header.toString('latin1', offset + 8, offset + 12) === 'vide') video = true;
      if (type === ['moov', 'trak', 'mdia'][level]) await boxes(pos + offset, pos + bytes, level + 1);
      pos += bytes;
    }
  }
  try {
    await boxes(0, size, 0);
    if (!video || !media) throw invalid;
  } finally {
    await handle.close();
  }
}

interface Stage {
  file: string;
  size: number;
  token?: string;
  expiresAt: number;
}

async function writeVideo(body: Readable, stage: Stage) {
  const file = await fs.promises.open(stage.file, 'wx', 0o600);
  const timeout = setTimeout(() => body.destroy(new HttpError(408, 'Upload timed out')), 5 * 60_000);
  try {
    let received = 0;
    for await (const chunk of body.iterator({ destroyOnReturn: false })) {
      received += chunk.length;
      if (received > stage.size) throw new HttpError(413, 'Upload exceeds Content-Length');
      await file.writeFile(chunk);
    }
    if (received !== stage.size) throw new HttpError(400, 'Incomplete upload');
  } finally {
    clearTimeout(timeout);
    await file.close();
  }
}

export function registerCutroom(api: FastifyInstance, config: Config, digest: Buffer) {
  // UploadManager clears tmpDir at startup, including interrupted writes and old capabilities.
  const dir = path.join(config.tmpDir, 'cutroom');
  fs.mkdirSync(dir, { mode: 0o700 });
  const stages = new Map<string, Stage>();

  async function remove(id: string, stage: Stage) {
    stage.expiresAt = 0;
    await fs.promises.rm(stage.file, { force: true });
    stages.delete(id);
  }
  const sweep = setInterval(() => {
    for (const [id, stage] of stages) {
      if (stage.expiresAt <= Date.now()) void remove(id, stage).catch(() => api.log.error('Cutroom cleanup failed; will retry'));
    }
  }, 30_000);
  sweep.unref();
  api.addHook('onClose', async () => {
    clearInterval(sweep);
    await Promise.all([...stages].map(([id, stage]) => remove(id, stage)));
  });

  api.addHook('onRequest', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('X-Robots-Tag', 'noindex, nofollow');
    reply.header('Content-Security-Policy', "default-src 'none'; sandbox");
    reply.header('Strict-Transport-Security', 'max-age=31536000');
    const read = req.method === 'GET' || req.method === 'HEAD';
    if (req.headers.host?.toLowerCase() !== (read ? config.contentHost : config.adminHost)) return reply.code(404).send();
    if (read) return;
    if (req.headers.origin !== undefined || req.headers.cookie !== undefined) throw new HttpError(403, 'Server requests only');
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(req.headers.authorization ?? '')?.[1];
    if (!token || !crypto.timingSafeEqual(crypto.createHash('sha256').update(token).digest(), digest)) {
      reply.header('WWW-Authenticate', 'Bearer');
      throw new HttpError(401, 'Invalid staging credential');
    }
    if (req.method === 'POST') {
      if (req.headers['content-type']?.toLowerCase() !== 'video/mp4' || req.headers['content-encoding']) throw new HttpError(415, 'Send raw video/mp4');
      const length = req.headers['content-length'];
      if (!length || req.headers['transfer-encoding']) throw new HttpError(411, 'Content-Length required');
      if (!/^\d+$/.test(length) || !Number(length)) throw new HttpError(400, 'Invalid Content-Length');
      if (Number(length) > MAX_BYTES) throw new HttpError(413, 'Video exceeds 300,000,000 bytes');
    }
  });
  api.addContentTypeParser('video/mp4', (_req, stream, done) => done(null, stream));
  api.post<{ Body: Readable }>(API, async (req, reply) => {
    const size = Number(req.headers['content-length']);
    const disk = await fs.promises.statfs(dir);
    const entries = [...stages.values()];
    const pending = entries.filter((stage) => !stage.token);
    const total = (items: Stage[]) => items.reduce((sum, item) => sum + item.size, size);
    if (entries.length >= 4 || pending.length >= 2 || total(entries) > 2 * MAX_BYTES) {
      throw new HttpError(429, 'Temporary staging is full');
    }
    if (disk.bavail * disk.bsize - total(pending) < config.minFreeBytes) throw new HttpError(507, 'Insufficient free space');

    // Reserve before yielding. Nothing is addressable until the complete file passes validation.
    const id = crypto.randomBytes(16).toString('hex');
    const stage: Stage = { file: path.join(dir, id), size, expiresAt: Infinity };
    stages.set(id, stage);
    try {
      await writeVideo(req.body, stage);
      await checkMp4(stage.file, size);
      stage.expiresAt = Date.now() + TTL;
      stage.token = crypto.randomBytes(32).toString('base64url');
      return reply.code(201).send({
        id, url: `${config.contentOrigin}${PUBLIC}/${stage.token}.mp4`, expiresAt: new Date(stage.expiresAt).toISOString(),
      });
    } catch (err) {
      await remove(id, stage);
      if (err instanceof HttpError) throw err;
      if (req.raw.aborted) throw new HttpError(400, 'Upload interrupted');
      throw new HttpError(500, 'Could not stage video');
    }
  });

  api.delete<{ Params: { id: string } }>(`${API}/:id`, async (req, reply) => {
    const stage = stages.get(req.params.id);
    if (stage?.token) await remove(req.params.id, stage);
    return reply.code(204).send();
  });

  async function serve(req: FastifyRequest<{ Params: { token: string } }>, reply: FastifyReply) {
    const stage = [...stages.values()].find((s) => s.token && `${s.token}.mp4` === req.params.token);
    if (!stage || stage.expiresAt <= Date.now()) return reply.code(404).send();
    const stat = await fs.promises.stat(stage.file);
    return sendFile(req, reply, stage.file, stat, { mime: 'video/mp4', fileName: 'video.mp4' });
  }
  api.get(`${PUBLIC}/:token`, serve);
}
