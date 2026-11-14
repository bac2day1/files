import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import decodeHeic from 'heic-decode';
import { HttpError, extOf } from './paths.js';
import { downscale, encodeJpeg, encodePng, hasTransparency, type Raster } from './pixels.js';
import { readPdn } from './pdn.js';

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

async function decodeSource(abs: string, ext: string): Promise<Raster> {
  const buffer = await fs.promises.readFile(abs);
  try {
    if (ext === 'pdn') return readPdn(buffer);
    const img = await decodeHeic({ buffer });
    return { width: img.width, height: img.height, data: new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.byteLength) };
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(415, 'This picture could not be read');
  }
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

export async function convertedPicture(cacheDir: string, abs: string, stat: fs.Stats, name: string): Promise<Converted> {
  const ext = extOf(name);
  if (stat.size > MAX_SOURCE_BYTES) throw new HttpError(413, 'This picture is too big to preview');
  const key = crypto.createHash('sha1').update(`${abs}|${stat.size}|${Math.round(stat.mtimeMs)}|v1`).digest('hex');
  for (const kind of ['jpg', 'png']) {
    const hit = await fs.promises.stat(path.join(cacheDir, `${key}.${kind}`)).catch(() => null);
    if (hit?.isFile()) return { file: path.join(cacheDir, `${key}.${kind}`), stat: hit, mime: kind === 'jpg' ? 'image/jpeg' : 'image/png' };
  }
  const running = inFlight.get(key);
  if (running) return running;

  const job = queue.then(async (): Promise<Converted> => {
    const small = downscale(await decodeSource(abs, ext), MAX_EDGE);
    const png = ext === 'pdn' || hasTransparency(small);
    const bytes = png ? encodePng(small) : encodeJpeg(small);
    await fs.promises.mkdir(cacheDir, { recursive: true });
    const file = path.join(cacheDir, `${key}.${png ? 'png' : 'jpg'}`);
    const tmp = `${file}.${process.pid}.tmp`;
    await fs.promises.writeFile(tmp, bytes);
    await fs.promises.rename(tmp, file).catch(async () => {
      await fs.promises.rm(tmp, { force: true });
    });
    void prune(cacheDir);
    const st = await fs.promises.stat(file);
    return { file, stat: st, mime: png ? 'image/png' : 'image/jpeg' };
  });
  const tracked = job.finally(() => inFlight.delete(key));
  inFlight.set(key, tracked);
  queue = tracked.catch(() => undefined);
  return tracked;
}
