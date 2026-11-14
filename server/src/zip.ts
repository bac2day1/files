import fs from 'node:fs';
import path from 'node:path';
import type { FastifyReply } from 'fastify';
import yazl from 'yazl';
import { isPacked } from './kinds.js';
import { HttpError } from './paths.js';
import { walkFiles } from './tree.js';
import { contentDisposition } from './sendFile.js';

export interface ZipItem {
  abs: string;
  /** Name the item has at the top level of the archive. */
  name: string;
  isDir: boolean;
}

interface ZipFileEntry {
  zipPath: string;
  abs: string;
  size: number;
  mtime: number;
}

export const ZIP_MAX_FILES = 20_000;

/** Works out exactly which files go in, refusing early when the job is too big. */
export async function planZip(items: ZipItem[], maxBytes: number): Promise<ZipFileEntry[]> {
  const files: ZipFileEntry[] = [];
  const seen = new Set<string>();
  let total = 0;
  const add = (entry: ZipFileEntry) => {
    if (seen.has(entry.zipPath)) return;
    seen.add(entry.zipPath);
    total += entry.size;
    files.push(entry);
    if (files.length > ZIP_MAX_FILES) throw new HttpError(413, `That is more than ${ZIP_MAX_FILES.toLocaleString()} files. Download smaller parts.`);
    if (total > maxBytes) throw new HttpError(413, 'That is too big for one ZIP. Download smaller parts.');
  };
  for (const item of items) {
    if (item.isDir) {
      let inner;
      try {
        inner = await walkFiles(item.abs, { maxFiles: ZIP_MAX_FILES });
      } catch (err) {
        if (err instanceof RangeError) throw new HttpError(413, `That is more than ${ZIP_MAX_FILES.toLocaleString()} files. Download smaller parts.`);
        throw err;
      }
      for (const f of inner) add({ zipPath: `${item.name}/${f.rel}`, abs: f.abs, size: f.size, mtime: f.mtime });
    } else {
      const st = await fs.promises.stat(item.abs);
      add({ zipPath: item.name, abs: item.abs, size: st.size, mtime: st.mtimeMs });
    }
  }
  return files;
}

export function sendZip(reply: FastifyReply, fileName: string, files: ZipFileEntry[]) {
  const zip = new yazl.ZipFile();
  for (const f of files) {
    zip.addFile(f.abs, f.zipPath, { mtime: new Date(f.mtime), compress: !isPacked(path.basename(f.abs)) });
  }
  zip.end();
  reply.raw.on('close', () => (zip.outputStream as unknown as NodeJS.ReadableStream & { destroy(): void }).destroy());
  return reply
    .header('Content-Type', 'application/zip')
    .header('Content-Disposition', contentDisposition('attachment', fileName))
    .header('Cache-Control', 'private, no-store')
    .header('X-Content-Type-Options', 'nosniff')
    .send(zip.outputStream);
}
