import { api } from './api';

interface InitResponse {
  id: string;
  chunkSize: number;
}

function sendChunk(url: string, blob: Blob, onProgress: (loaded: number) => void, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded);
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) return resolve();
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

export type Conflict = 'rename' | 'replace' | 'skip';

export interface UploadResult {
  name: string;
  replaced: boolean;
  skipped: boolean;
}

/** Uploads in small pieces so files of any size fit under Cloudflare's per-request limit, and resumes after hiccups. */
export async function uploadFile(
  file: File,
  dir: string,
  onProgress: (fraction: number) => void,
  signal: AbortSignal,
  conflict: Conflict = 'rename',
  folder = '',
): Promise<UploadResult> {
  const created = await api<InitResponse>('POST', '/api/uploads', { dir, folder, name: file.name, size: file.size, conflict });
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
