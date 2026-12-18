import { api } from './api';

interface InitResponse {
  id: string;
  chunkSize: number;
}

function sendChunk(url: string, blob: Blob, onProgress: (loaded: number) => void, signal: AbortSignal, method = 'PUT'): Promise<string> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, url);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded);
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) return resolve(xhr.responseText);
      let message = 'Upload failed';
      try {
        message = JSON.parse(xhr.responseText).error ?? message;
      } catch {
        /* keep default */
      }
      const err = new Error(message) as Error & { fatal?: boolean };
      err.fatal = xhr.status !== 409 && xhr.status < 500;
      reject(err);
    };
    xhr.onerror = () => reject(new Error('Network problem'));
    xhr.onabort = () => reject(new DOMException('Cancelled', 'AbortError'));
    signal.addEventListener('abort', () => xhr.abort(), { once: true });
    xhr.send(blob);
  });
}

export type Conflict = 'rename' | 'replace' | 'skip' | 'merge';

/** For a photo that matches one already in the folder: the existing file's name, and whether to copy its details onto the new file. */
export interface MergeOptions {
  mergeInto?: string;
  inherit?: boolean;
}

export interface UploadResult {
  name: string;
  replaced: boolean;
  skipped: boolean;
  merged?: boolean;
  inherited?: boolean;
}

export interface BatchEntry extends MergeOptions {
  file: File;
  folder: string;
  conflict: Conflict;
}

export type BatchResult = UploadResult | { error: string };

/** How a batch is laid out on the wire, and where each file's bytes start (so progress can be shared out per file). */
export function encodeBatch(dir: string, entries: BatchEntry[]): { body: Blob; starts: number[] } {
  const head = new TextEncoder().encode(
    JSON.stringify({ dir, files: entries.map((e) => ({ folder: e.folder, name: e.file.name, size: e.file.size, conflict: e.conflict, mergeInto: e.mergeInto, inherit: e.inherit })) }),
  );
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, head.length);
  const starts: number[] = [];
  let at = 4 + head.length;
  for (const e of entries) {
    starts.push(at);
    at += e.file.size;
  }
  return { body: new Blob([length, head, ...entries.map((e) => e.file)]), starts };
}

/** Sends many small files in one request. Each file gets its own result, so one bad file does not sink the rest. */
export async function uploadBatch(entries: BatchEntry[], dir: string, onProgress: (loaded: number, starts: number[]) => void, signal: AbortSignal): Promise<BatchResult[]> {
  const { body, starts } = encodeBatch(dir, entries);
  const text = await sendChunk('/api/uploads/batch', body, (loaded) => onProgress(loaded, starts), signal, 'POST');
  const results = (JSON.parse(text) as { results?: BatchResult[] }).results;
  if (!Array.isArray(results) || results.length !== entries.length) throw new Error('The server gave an unexpected answer');
  return results;
}

/** Uploads in small pieces so files of any size fit under Cloudflare's per-request limit, and resumes after hiccups. */
export async function uploadFile(
  file: File,
  dir: string,
  onProgress: (fraction: number) => void,
  signal: AbortSignal,
  conflict: Conflict = 'rename',
  folder = '',
  merge: MergeOptions = {},
): Promise<UploadResult> {
  const created = await api<InitResponse>('POST', '/api/uploads', { dir, folder, name: file.name, size: file.size, conflict, ...merge });
  const base = `/api/uploads/${created.id}`;
  let offset = 0;
  let retries = 0;
  try {
    while (offset < file.size) {
      const end = Math.min(file.size, offset + created.chunkSize);
      try {
        await sendChunk(`${base}?offset=${offset}`, file.slice(offset, end), (loaded) => onProgress((offset + loaded) / file.size), signal);
        offset = end;
        retries = 0;
      } catch (err) {
        if ((err as Error).name === 'AbortError' || (err as { fatal?: boolean }).fatal || ++retries > 4) throw err;
        await new Promise((r) => setTimeout(r, 1000 * retries));
        offset = (await api<{ received: number }>('GET', base)).received;
      }
    }
    const done = await api<UploadResult>('POST', `${base}/complete`);
    onProgress(1);
    return done;
  } catch (err) {
    void api('DELETE', base).catch(() => {});
    throw err;
  }
}
