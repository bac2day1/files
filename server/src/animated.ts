import fs from 'node:fs';
import { extOf } from './paths.js';

type ReadAt = (pos: number, len: number) => Promise<Buffer>;

/** True when a GIF has more than one frame. Walks the block structure, so it never loads the whole file. */
async function gifAnimated(read: ReadAt, size: number): Promise<boolean> {
  const head = await read(0, 13);
  if (head.length < 13 || !head.toString('latin1', 0, 3).startsWith('GIF')) return false;
  let pos = 13;
  if (head[10]! & 0x80) pos += 3 * (1 << ((head[10]! & 7) + 1));
  let frames = 0;
  while (pos < size) {
    const [type] = await read(pos, 1);
    pos += 1;
    if (type === 0x3b || type === undefined) break;
    if (type === 0x2c) {
      if (++frames > 1) return true;
      const desc = await read(pos, 9);
      if (desc.length < 9) break;
      pos += 9;
      if (desc[8]! & 0x80) pos += 3 * (1 << ((desc[8]! & 7) + 1));
      pos += 1; // minimum code size
    } else if (type === 0x21) {
      pos += 1; // extension label
    } else {
      break;
    }
    for (;;) {
      const [len] = await read(pos, 1);
      pos += 1;
      if (len === undefined || len === 0) break;
      pos += len;
    }
  }
  return false;
}

async function webpAnimated(read: ReadAt): Promise<boolean> {
  const head = await read(0, 32);
  if (head.length < 21 || head.toString('latin1', 0, 4) !== 'RIFF' || head.toString('latin1', 8, 12) !== 'WEBP') return false;
  return head.toString('latin1', 12, 16) === 'VP8X' && (head[20]! & 0x02) !== 0;
}

/** APNG marks itself with an acTL chunk that must come before the picture data. */
async function pngAnimated(read: ReadAt, size: number): Promise<boolean> {
  const sig = await read(0, 8);
  if (sig.length < 8 || sig[0] !== 0x89 || sig.toString('latin1', 1, 4) !== 'PNG') return false;
  let pos = 8;
  for (let i = 0; i < 64 && pos + 8 <= size; i++) {
    const h = await read(pos, 8);
    if (h.length < 8) break;
    const type = h.toString('latin1', 4, 8);
    if (type === 'acTL') return true;
    if (type === 'IDAT' || type === 'IEND') break;
    pos += 12 + h.readUInt32BE(0);
  }
  return false;
}

export async function detectAnimated(read: ReadAt, size: number, ext: string): Promise<boolean> {
  try {
    if (ext === 'gif') return await gifAnimated(read, size);
    if (ext === 'webp') return await webpAnimated(read);
    if (ext === 'png') return await pngAnimated(read, size);
  } catch {
    // an unreadable or odd file is simply shown as a still picture
  }
  return false;
}

export async function isAnimatedFile(abs: string, name: string, size: number): Promise<boolean> {
  const ext = extOf(name);
  if (ext !== 'gif' && ext !== 'webp' && ext !== 'png') return false;
  const handle = await fs.promises.open(abs, 'r');
  try {
    // reads are served from a 64 KB window so walking a big GIF stays cheap
    const WINDOW = 64 * 1024;
    let start = -1;
    let win = Buffer.alloc(0);
    const read: ReadAt = async (pos, len) => {
      if (pos >= size) return Buffer.alloc(0);
      if (start < 0 || pos < start || pos + len > start + win.length) {
        const buf = Buffer.alloc(WINDOW);
        const { bytesRead } = await handle.read(buf, 0, WINDOW, pos);
        win = buf.subarray(0, bytesRead);
        start = pos;
      }
      return win.subarray(pos - start, pos - start + len);
    };
    return await detectAnimated(read, size, ext);
  } finally {
    await handle.close();
  }
}
