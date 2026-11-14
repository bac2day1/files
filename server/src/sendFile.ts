import fs from 'node:fs';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { parseRange } from './range.js';

export interface SendOptions {
  mime: string;
  download?: boolean;
  fileName: string;
  headers?: Record<string, string>;
}

export function contentDisposition(kind: 'inline' | 'attachment', fileName: string): string {
  const ascii = fileName.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

/** Streams a file with HTTP Range support so video can seek and resume. */
export function sendFile(req: FastifyRequest, reply: FastifyReply, abs: string, stat: fs.Stats, opts: SendOptions) {
  const range = parseRange(req.headers.range, stat.size);
  reply.header('Accept-Ranges', 'bytes');
  reply.header('Content-Type', opts.mime);
  reply.header('Last-Modified', stat.mtime.toUTCString());
  reply.header('Content-Disposition', contentDisposition(opts.download ? 'attachment' : 'inline', opts.fileName));
  for (const [k, v] of Object.entries(opts.headers ?? {})) reply.header(k, v);

  if (range === 'invalid') {
    return reply.code(416).header('Content-Range', `bytes */${stat.size}`).send();
  }
  if (range) {
    reply.code(206);
    reply.header('Content-Range', `bytes ${range.start}-${range.end}/${stat.size}`);
    reply.header('Content-Length', range.end - range.start + 1);
    return reply.send(fs.createReadStream(abs, { start: range.start, end: range.end }));
  }
  reply.header('Content-Length', stat.size);
  return reply.send(fs.createReadStream(abs));
}
