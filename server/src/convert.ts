import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import decodeHeic from 'heic-decode';
import decodeIco from 'decode-ico';
import sharp from 'sharp';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { isVideo, kindOf } from './kinds.js';
import { sendFile } from './sendFile.js';
import { HttpError, extOf } from './paths.js';
import { downscale, encodeJpeg, encodePng, hasTransparency, type Raster } from './pixels.js';
import { readPdn } from './pdn.js';
import type { PhotoMetadata } from './photoMetadata.js';

const execFileAsync = promisify(execFile);
const FFMPEG_TIMEOUT_MS = 15_000;
const FFMPEG_MAX_BUFFER = 32 * 1024 * 1024;

/** Pictures browsers cannot show directly. They are converted once to an ordinary picture and kept in a small cache. */
const CONVERTIBLE = new Set(['heic', 'heif', 'pdn']);
export const isConvertible = (name: string) => CONVERTIBLE.has(extOf(name));

const MAX_SOURCE_BYTES = 80 * 1024 * 1024;
const MAX_EDGE = 2560;
const CACHE_LIMIT_BYTES = 400 * 1024 * 1024;

export interface Converted {
  file: string;
  stat: fs.Stats;
  mime: string;
}

async function decodeSource(buffer: Buffer, ext: string): Promise<Raster> {
  try {
    if (ext === 'pdn') return readPdn(buffer);
    const img = await decodeHeic({ buffer });
    return { width: img.width, height: img.height, data: new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.byteLength) };
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(415, 'This picture could not be read');
  }
}

const options = { limitInputPixels: 64_000_000 };

/** Always start with the source, never the smaller Quick Look preview. */
export async function picture(abs: string, stat: fs.Stats, name: string, animated = false) {
  if (kindOf(name) !== 'image') throw new HttpError(415, 'Choose a picture');
  if (stat.size > MAX_SOURCE_BYTES) throw new HttpError(413, 'Pictures must be 80 MB or smaller to convert or edit');
  const bytes = await fs.promises.readFile(abs);
  const ext = extOf(name);
  if (isConvertible(name)) {
    const { data, width, height } = await decodeSource(bytes, ext);
    return sharp(data, { ...options, raw: { width, height, channels: 4 } });
  }
  if (ext === 'ico') {
    const icon = decodeIco(bytes).sort((a, b) => b.width * b.height - a.width * a.height)[0];
    if (!icon) throw new HttpError(415, 'This icon has no picture');
    if (icon.type === 'png') return sharp(icon.data, options);
    return sharp(Buffer.from(icon.data), { ...options, raw: { width: icon.width, height: icon.height, channels: 4 } });
  }
  return sharp(bytes, { ...options, animated: animated && ['gif', 'webp'].includes(ext) }).autoOrient();
}

export async function previewPicture(abs: string, stat: fs.Stats, name: string, size: number) {
  // A 64 MP enhanced PNG can exceed the editor's buffer limit. Decode from disk for small previews.
  const image = extOf(name) === 'png' && stat.size <= options.limitInputPixels * 4
    ? sharp(abs, options).autoOrient()
    : await picture(abs, stat, name);
  return image.resize(size, size, { fit: 'inside', withoutEnlargement: true });
}

// One conversion at a time keeps memory use predictable, and identical requests share the same work.
let queue: Promise<unknown> = Promise.resolve();
const inFlight = new Map<string, Promise<Converted>>();

async function prune(dir: string) {
  const names = await fs.promises.readdir(dir).catch(() => [] as string[]);
  const files = (
    await Promise.all(
      names.map(async (n) => {
        const st = await fs.promises.stat(path.join(dir, n)).catch(() => null);
        return st?.isFile() ? { n, size: st.size, at: st.atimeMs } : null;
      }),
    )
  ).filter((f): f is { n: string; size: number; at: number } => !!f);
  let total = files.reduce((a, f) => a + f.size, 0);
  for (const f of files.sort((a, b) => a.at - b.at)) {
    if (total <= CACHE_LIMIT_BYTES) break;
    await fs.promises.rm(path.join(dir, f.n), { force: true }).catch(() => undefined);
    total -= f.size;
  }
}

async function cachedPicture(cacheDir: string, abs: string, stat: fs.Stats, format: 'preview' | 'thumbnail' | 'gallery' | 'jpg' | 'png' | 'gif' | 'webp' | 'tiff', render: () => Promise<{ bytes: Buffer; kind: string }>, metadata?: PhotoMetadata): Promise<Converted> {
  const key = crypto.createHash('sha256').update(`${abs}|${stat.ino}|${stat.size}|${stat.mtimeMs}|${stat.ctimeMs}|${format}${metadata ? ':metadata-v2' : ''}`).digest('hex');
  for (const kind of format === 'preview' ? ['jpg', 'png'] : [format === 'thumbnail' || format === 'gallery' ? 'webp' : format]) {
    const hit = await fs.promises.stat(path.join(cacheDir, `${key}.${kind}`)).catch(() => null);
    if (hit?.isFile()) return { file: path.join(cacheDir, `${key}.${kind}`), stat: hit, mime: kind === 'jpg' ? 'image/jpeg' : `image/${kind}` };
  }
  const running = inFlight.get(key);
  if (running) return running;

  const job = queue.then(async (): Promise<Converted> => {
    const { bytes, kind } = await render();
    await fs.promises.mkdir(cacheDir, { recursive: true });
    const file = path.join(cacheDir, `${key}.${kind}`);
    const tmp = `${file}.${process.pid}.tmp.${kind}`;
    await fs.promises.writeFile(tmp, bytes);
    try {
      await metadata?.copy(abs, tmp);
      await fs.promises.rename(tmp, file);
    } catch (error) {
      await fs.promises.rm(tmp, { force: true });
      throw error;
    }
    void prune(cacheDir);
    const st = await fs.promises.stat(file);
    return { file, stat: st, mime: kind === 'jpg' ? 'image/jpeg' : `image/${kind}` };
  });
  const tracked = job.finally(() => inFlight.delete(key));
  inFlight.set(key, tracked);
  queue = tracked.catch(() => undefined);
  return tracked;
}

export async function thumbnail(cacheDir: string, abs: string, stat: fs.Stats, name: string, format: 'thumbnail' | 'gallery' = 'thumbnail'): Promise<Converted> {
  const size = format === 'gallery' ? 640 : 128;
  return cachedPicture(cacheDir, abs, stat, format, async () => {
    const image = await previewPicture(abs, stat, name, size);
    const bytes = await image.webp().toBuffer();
    return { bytes, kind: 'webp' };
  });
}

async function grabVideoFrame(abs: string, seekSeconds?: number): Promise<Buffer> {
  const args = ['-v', 'error', '-nostdin'];
  if (seekSeconds !== undefined) args.push('-ss', String(seekSeconds));
  args.push('-i', abs, '-an', '-sn', '-dn', '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1');
  const { stdout } = await execFileAsync('ffmpeg', args, {
    encoding: 'buffer',
    timeout: FFMPEG_TIMEOUT_MS,
    maxBuffer: FFMPEG_MAX_BUFFER,
    windowsHide: true,
  });
  return stdout;
}

export async function videoThumbnail(cacheDir: string, abs: string, stat: fs.Stats, name: string, format: 'thumbnail' | 'gallery' = 'thumbnail'): Promise<Converted> {
  if (!isVideo(name)) throw new HttpError(415, 'Choose a video');
  const size = format === 'gallery' ? 640 : 128;
  return cachedPicture(cacheDir, abs, stat, format, async () => {
    let frame: Buffer;
    try {
      frame = await grabVideoFrame(abs, 0.1).catch((err) => {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') throw err;
        return Buffer.alloc(0);
      });
      if (frame.length === 0) frame = await grabVideoFrame(abs);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') throw new HttpError(404, 'Video thumbnail unavailable');
      throw new HttpError(415, 'This video could not be read');
    }
    if (frame.length === 0) throw new HttpError(415, 'This video could not be read');
    const bytes = await sharp(frame, options)
      .resize(size, size, { fit: 'inside', withoutEnlargement: true })
      .webp()
      .toBuffer();
    return { bytes, kind: 'webp' };
  });
}

export async function convertedPicture(cacheDir: string, abs: string, stat: fs.Stats, name: string): Promise<Converted> {
  const ext = extOf(name);
  if (stat.size > MAX_SOURCE_BYTES) throw new HttpError(413, 'This picture is too big to preview');
  return cachedPicture(cacheDir, abs, stat, 'preview', async () => {
    const small = downscale(await decodeSource(await fs.promises.readFile(abs), ext), MAX_EDGE);
    const png = ext === 'pdn' || hasTransparency(small);
    return { bytes: png ? encodePng(small) : encodeJpeg(small), kind: png ? 'png' : 'jpg' };
  });
}

export async function downloadPicture(req: FastifyRequest, reply: FastifyReply, dataDir: string, abs: string, stat: fs.Stats, name: string, format: unknown) {
  if (format !== 'jpg' && format !== 'png' && format !== 'gif' && format !== 'webp' && format !== 'tiff') throw new HttpError(400, 'Choose JPG, PNG, WebP, GIF or TIFF');
  if (kindOf(name) !== 'image') throw new HttpError(415, 'Choose a picture');
  const fileName = `${name.slice(0, name.lastIndexOf('.'))}.${format}`;
  const headers = { 'Cache-Control': 'private, no-store', 'Content-Security-Policy': "default-src 'none'; sandbox" };
  const ext = extOf(name);
  if (ext === format || (ext === 'jpeg' && format === 'jpg')) {
    return sendFile(req, reply, abs, stat, { fileName, mime: format === 'jpg' ? 'image/jpeg' : `image/${format}`, download: true, headers });
  }
  const result = await cachedPicture(path.join(dataDir, 'previews'), abs, stat, format, async () => {
    try {
      const image = await picture(abs, stat, name, format === 'gif' || format === 'webp');
      if (format === 'jpg') image.flatten({ background: '#fff' }).jpeg({ quality: 96, chromaSubsampling: '4:4:4' });
      else if (format === 'gif') image.gif();
      else if (format === 'webp') image.webp({ quality: 95 });
      else if (format === 'tiff') {
        const density = (await image.metadata()).density ?? 300;
        image.tiff({ compression: 'lzw', xres: density / 25.4, yres: density / 25.4, resolutionUnit: 'inch' });
      }
      else image.png();
      return { bytes: await image.toBuffer(), kind: format };
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(415, 'This picture could not be converted. Try downloading the original.');
    }
  }, req.tenant?.metadata);
  return sendFile(req, reply, result.file, result.stat, { fileName, mime: result.mime, download: true, headers });
}
