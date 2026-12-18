import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform, type Readable } from 'node:stream';
import { HttpError, cleanName, dirSize, extOf, isAllowedUpload } from './paths.js';
import { sameBytes, uniqueName } from './tree.js';

export type Conflict = 'rename' | 'replace' | 'skip' | 'merge';

export interface UploadOutcome {
  name: string;
  replaced: boolean;
  skipped: boolean;
  /** The upload became the newest version of an existing photo. */
  merged?: boolean;
  /** The existing photo's details (date, location, camera) were copied onto the new file. */
  inherited?: boolean;
}

export interface UploadContext {
  /** Who is uploading: 'admin' or a pass id. Sessions can only be touched by their owner. */
  owner: string;
  kind: 'admin' | 'pass';
  dirAbs: string;
  /** Create the folder (and any missing parents) when it does not exist yet, so a dropped folder keeps its shape. */
  createDir?: boolean;
  maxFileBytes: number;
  /** Optional cap on total folder size (applies to pass uploads). */
  maxFolderBytes?: number;
  /** Only these extensions may be uploaded (on top of the normal allow-list). */
  allowedExts?: string[];
  /** What to do when a file with the same name is already there. Defaults to keeping both. */
  conflict?: Conflict;
  /** Called with the existing file just before it is replaced, so its old version can be kept. */
  onReplace?: (existingAbs: string, name: string) => Promise<void>;
  /** The existing photo this upload matches by name (any file type). Used by the 'merge' choice and by copying details. */
  mergeInto?: string;
  /** Copy the matching photo's details (date taken, location, camera) onto the new file. */
  inherit?: boolean;
  /** Makes the finished upload the newest version of `mergeInto`. Returns the photo's name afterwards, which may have a new extension. */
  onMerge?: (tmp: string, existing: string, uploadName: string, inherit: boolean) => Promise<{ name: string; inherited: boolean }>;
  /** Copies details from `existing` onto a separately saved new file. Returns whether it worked. */
  onInherit?: (existing: string, saved: string) => Promise<boolean>;
}

interface Session {
  id: string;
  owner: string;
  dirAbs: string;
  name: string;
  size: number;
  received: number;
  tmp: string;
  busy: boolean;
  touched: number;
  kind: 'admin' | 'pass';
  conflict: Conflict;
  onReplace?: UploadContext['onReplace'];
  mergeInto?: string;
  inherit: boolean;
  onMerge?: UploadContext['onMerge'];
  onInherit?: UploadContext['onInherit'];
}

const MAX_CHUNK = 32 * 1024 * 1024;
export const CHUNK_BODY_LIMIT = MAX_CHUNK;

export class UploadManager {
  private sessions = new Map<string, Session>();
  private placeLock: Promise<unknown> = Promise.resolve();
  private timer: NodeJS.Timeout;

  constructor(
    private tmpDir: string,
    private minFreeBytes: number,
    private statfsPath: string,
  ) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.mkdirSync(tmpDir, { recursive: true });
    this.timer = setInterval(() => void this.sweep(), 10 * 60 * 1000);
    this.timer.unref();
  }

  close() {
    clearInterval(this.timer);
  }

  private async sweep() {
    const cutoff = Date.now() - 6 * 3600 * 1000;
    for (const s of [...this.sessions.values()]) {
      if (!s.busy && s.touched < cutoff) await this.drop(s);
    }
  }

  private async drop(s: Session) {
    this.sessions.delete(s.id);
    await fs.promises.rm(s.tmp, { force: true });
  }

  private get(id: string, owner: string): Session {
    const s = this.sessions.get(id);
    if (!s || s.owner !== owner) throw new HttpError(404, 'Upload not found');
    s.touched = Date.now();
    return s;
  }

  async init(ctx: UploadContext, rawName: unknown, rawSize: unknown) {
    const name = cleanName(rawName);
    if (!name) throw new HttpError(400, 'That file name cannot be used');
    if (!isAllowedUpload(name, ctx.kind)) throw new HttpError(415, 'That file type is not allowed here');
    if (ctx.allowedExts?.length && !ctx.allowedExts.includes(extOf(name))) {
      throw new HttpError(415, `This link only accepts: ${ctx.allowedExts.join(', ')}`);
    }
    if (typeof rawSize !== 'number' || !Number.isInteger(rawSize) || rawSize < 0) throw new HttpError(400, 'Invalid size');
    if (rawSize > ctx.maxFileBytes) throw new HttpError(413, 'File is too large');

    if (ctx.createDir) {
      await fs.promises.mkdir(ctx.dirAbs, { recursive: true }).catch(() => {
        throw new HttpError(409, 'A file is in the way of that folder');
      });
    }
    const dirStat = await fs.promises.stat(ctx.dirAbs).catch(() => null);
    if (!dirStat?.isDirectory()) throw new HttpError(404, 'Folder not found');

    let pending = 0;
    for (const s of this.sessions.values()) if (s.dirAbs === ctx.dirAbs) pending += s.size;
    if (ctx.maxFolderBytes !== undefined) {
      const used = await dirSize(ctx.dirAbs);
      if (used + pending + rawSize > ctx.maxFolderBytes) throw new HttpError(413, 'This folder is full');
    }
    const fsInfo = await fs.promises.statfs(this.statfsPath);
    if (fsInfo.bavail * fsInfo.bsize - rawSize < this.minFreeBytes) throw new HttpError(507, 'The server is low on disk space');

    const id = crypto.randomBytes(16).toString('hex');
    const tmp = path.join(this.tmpDir, `${id}.part`);
    await fs.promises.writeFile(tmp, '', { mode: 0o600 });
    this.sessions.set(id, {
      id,
      owner: ctx.owner,
      dirAbs: ctx.dirAbs,
      name,
      size: rawSize,
      received: 0,
      tmp,
      busy: false,
      touched: Date.now(),
      kind: ctx.kind,
      conflict: ctx.conflict ?? 'rename',
      onReplace: ctx.onReplace,
      mergeInto: ctx.mergeInto,
      inherit: !!ctx.inherit,
      onMerge: ctx.onMerge,
      onInherit: ctx.onInherit,
    });
    return { id, name };
  }

  status(id: string, owner: string) {
    const s = this.get(id, owner);
    return { received: s.received, size: s.size };
  }

  async append(id: string, owner: string, offset: number, body: Readable) {
    const s = this.get(id, owner);
    if (s.busy) throw new HttpError(409, 'Another chunk is still being written');
    if (offset !== s.received) throw new HttpError(409, `Expected offset ${s.received}`);
    s.busy = true;
    const before = s.received;
    let count = 0;
    const limiter = new Transform({
      transform: (chunk: Buffer, _enc, cb) => {
        count += chunk.length;
        if (count > MAX_CHUNK || before + count > s.size) cb(new HttpError(413, 'Chunk too large'));
        else cb(null, chunk);
      },
    });
    try {
      await pipeline(body, limiter, fs.createWriteStream(s.tmp, { flags: 'a' }));
      s.received = before + count;
    } catch (err) {
      // Roll the file back to the last confirmed size so the client can retry the chunk.
      await fs.promises.truncate(s.tmp, before).catch(() => {});
      throw err instanceof HttpError ? err : new HttpError(400, 'Upload interrupted');
    } finally {
      s.busy = false;
    }
    return { received: s.received };
  }

  async complete(id: string, owner: string) {
    const s = this.get(id, owner);
    if (s.busy) throw new HttpError(409, 'Upload still in progress');
    if (s.received !== s.size) throw new HttpError(400, 'Upload is incomplete');
    const run = this.placeLock.then(async (): Promise<UploadOutcome> => {
      const wanted = path.join(s.dirAbs, s.name);
      const into = s.mergeInto ? path.join(s.dirAbs, s.mergeInto) : undefined;
      const intoStat = into ? await fs.promises.lstat(into).catch(() => null) : null;
      if (s.conflict === 'merge' && s.onMerge && s.mergeInto && into && intoStat?.isFile()) {
        if (await sameBytes(s.tmp, into)) {
          await this.drop(s);
          return { name: s.mergeInto, replaced: false, skipped: true };
        }
        const merged = await s.onMerge(s.tmp, s.mergeInto, s.name, s.inherit);
        await this.drop(s);
        return { name: merged.name, replaced: true, skipped: false, merged: true, inherited: s.inherit ? merged.inherited : undefined };
      }
      const clash = await fs.promises.lstat(wanted).catch(() => null);
      if (clash && s.conflict === 'skip') {
        await this.drop(s);
        return { name: s.name, replaced: false, skipped: true };
      }
      const replacing = !!clash?.isFile() && s.conflict === 'replace';
      // Sending the same file again changes nothing, so keep the one that is there and save no extra copy.
      if (replacing && (await sameBytes(s.tmp, wanted))) {
        await this.drop(s);
        return { name: s.name, replaced: false, skipped: true };
      }
      const finalName = clash && !replacing ? await uniqueName(s.dirAbs, s.name) : s.name;
      const dest = path.join(s.dirAbs, finalName);
      if (replacing) await s.onReplace?.(dest, finalName);
      await fs.promises.rename(s.tmp, dest).catch(async (err: NodeJS.ErrnoException) => {
        if (err.code !== 'EXDEV') throw err;
        await fs.promises.copyFile(s.tmp, dest);
        await fs.promises.rm(s.tmp, { force: true });
      });
      this.sessions.delete(s.id);
      const inherited = s.inherit && s.mergeInto && intoStat?.isFile() && s.onInherit ? await s.onInherit(s.mergeInto, finalName) : undefined;
      return { name: finalName, replaced: replacing, skipped: false, inherited };
    });
    this.placeLock = run.catch(() => {});
    return run;
  }

  async abort(id: string, owner: string) {
    const s = this.get(id, owner);
    if (s.busy) throw new HttpError(409, 'Upload still in progress');
    await this.drop(s);
  }
}
