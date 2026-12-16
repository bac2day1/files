import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Config } from './config.js';
import type { Store, TrashItem, VersionRecord } from './db.js';
import { docToDocx, docxToHtml, type DocNode, type WordPage } from './docx.js';
import { isDocx, isTextual, kindOf } from './kinds.js';
import { HttpError, cleanSegments, dirSize, extOf, resolveSafe, type Resolved } from './paths.js';
import { baseOf, exists, isInside, moveAcross, parentOf, rebase, uniqueName } from './tree.js';

const MAX_VERSIONS_PER_FILE = 10;
const MAX_TEXT_VERSIONS = 51; // the original upload plus the 50 most recent
export const MAX_EDIT_BYTES = 1024 * 1024;
const MAX_DOCX_BYTES = 10 * 1024 * 1024;
const newId = () => crypto.randomBytes(6).toString('hex');
// Same-sized replacements can share a timestamp, but the newly installed file has its own identity.
export const revOf = (st: Pick<fs.Stats, 'ino' | 'mtimeMs' | 'size'>) => `${st.ino}-${st.mtimeMs}-${st.size}`;
export const withExtension = (rel: string, ext: string) => `${rel.slice(0, rel.lastIndexOf('.'))}.${ext}`;

/** Swaps a finished temp file into place. Windows can briefly refuse a rename, so retry and then overwrite directly. */
async function replaceFile(tmp: string, dest: string, bytes: Buffer) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await fs.promises.rename(tmp, dest);
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EPERM' && (err as NodeJS.ErrnoException).code !== 'EBUSY') throw err;
      await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
    }
  }
  await fs.promises.writeFile(dest, bytes);
  await fs.promises.rm(tmp, { force: true });
}

/**
 * Everything that changes where things live or keeps old copies: Trash, version history,
 * and keeping links, stars and history attached when items are renamed or moved.
 */
export class Library {
  constructor(
    private config: Config,
    private store: Store,
  ) {}

  private get root() {
    return this.config.filesDir;
  }

  /** Keeps links, stars and history pointing at the same things after a rename or move. */
  followMove(from: string, to: string) {
    const d = this.store.data;
    for (const s of d.shares) {
      if (s.names && parentOf(from) === s.path && s.names.includes(baseOf(from))) {
        const stays = parentOf(to) === s.path;
        s.names = s.names.filter((n) => n !== baseOf(from));
        if (stays) s.names.push(baseOf(to));
      }
    }
    d.shares = d.shares.filter((s) => !s.names || s.names.length > 0);
    for (const s of d.shares) s.path = rebase(s.path, from, to);
    for (const p of d.passes) p.path = rebase(p.path, from, to);
    d.favorites = d.favorites.map((f) => rebase(f, from, to));
    for (const v of d.versions) v.path = rebase(v.path, from, to);
  }

  // ---- Trash ----

  async trash(rel: string): Promise<TrashItem> {
    const target = await resolveSafe(this.root, rel);
    if (target.segments.length === 0) throw new HttpError(400, 'Cannot delete the top folder');
    if (!target.stat || !(target.stat.isDirectory() || target.stat.isFile())) throw new HttpError(404, 'Not found');
    const id = newId();
    const dir = path.join(this.config.trashDir, id);
    await fs.promises.mkdir(dir, { recursive: true });
    const size = target.stat.isDirectory() ? await dirSize(target.abs) : target.stat.size;
    await moveAcross(target.abs, path.join(dir, 'item'));

    const itemPath = target.segments.join('/');
    const item: TrashItem = {
      id,
      path: itemPath,
      name: baseOf(itemPath),
      type: target.stat.isDirectory() ? 'dir' : 'file',
      size,
      deletedAt: Date.now(),
    };
    const d = this.store.data;
    d.trash.push(item);
    // Links to something in Trash stay off even after it is restored; the owner makes new ones on purpose.
    d.shares = d.shares.filter((s) => !isInside(s.path, itemPath));
    for (const s of d.shares) {
      if (s.names && parentOf(itemPath) === s.path) s.names = s.names.filter((n) => n !== baseOf(itemPath));
    }
    d.shares = d.shares.filter((s) => !s.names || s.names.length > 0);
    d.passes = d.passes.filter((p) => !isInside(p.path, itemPath));
    d.favorites = d.favorites.filter((f) => !isInside(f, itemPath));
    this.store.log('delete', itemPath);
    await this.store.save();
    return item;
  }

  private async ensureFolder(rel: string): Promise<string> {
    const segments = cleanSegments(rel);
    if (!segments) throw new HttpError(400, 'Invalid path');
    let abs = this.root;
    for (const seg of segments) {
      abs = path.join(abs, seg);
      const st = await fs.promises.lstat(abs).catch(() => null);
      if (!st) await fs.promises.mkdir(abs);
      else if (!st.isDirectory()) throw new HttpError(409, 'A file is in the way of the original folder');
    }
    return abs;
  }

  async restore(id: string): Promise<{ path: string }> {
    const d = this.store.data;
    const item = d.trash.find((t) => t.id === id);
    if (!item) throw new HttpError(404, 'That item is no longer in Trash');
    const src = path.join(this.config.trashDir, id, 'item');
    if (!(await exists(src))) {
      d.trash = d.trash.filter((t) => t.id !== id);
      await this.store.save();
      throw new HttpError(404, 'That item is no longer in Trash');
    }
    const parentRel = parentOf(item.path);
    const parentAbs = await this.ensureFolder(parentRel);
    const name = await uniqueName(parentAbs, item.name, '(restored)');
    await moveAcross(src, path.join(parentAbs, name));
    await fs.promises.rm(path.join(this.config.trashDir, id), { recursive: true, force: true });
    d.trash = d.trash.filter((t) => t.id !== id);
    const restored = parentRel ? `${parentRel}/${name}` : name;
    this.store.log('restore', restored);
    await this.store.save();
    return { path: restored };
  }

  async purge(id: string): Promise<void> {
    const d = this.store.data;
    const item = d.trash.find((t) => t.id === id);
    if (!item) return;
    await fs.promises.rm(path.join(this.config.trashDir, id), { recursive: true, force: true });
    d.trash = d.trash.filter((t) => t.id !== id);
    // Old versions only make sense next to a file that exists; once it is gone for good, so is its history.
    if (!(await exists(path.join(this.root, ...item.path.split('/'))))) {
      for (const v of d.versions.filter((v) => isInside(v.path, item.path))) await this.dropVersionFile(v.id);
      d.versions = d.versions.filter((v) => !isInside(v.path, item.path));
    }
  }

  async emptyTrash(): Promise<number> {
    const ids = this.store.data.trash.map((t) => t.id);
    for (const id of ids) await this.purge(id);
    if (ids.length) await this.store.save();
    return ids.length;
  }

  /** Removes whatever has sat in Trash longer than the owner's setting. */
  async pruneTrash(now = Date.now()): Promise<number> {
    const days = this.store.data.settings.trashDays;
    if (!days) return 0;
    const cutoff = now - days * 24 * 3600 * 1000;
    const old = this.store.data.trash.filter((t) => t.deletedAt < cutoff);
    for (const t of old) await this.purge(t.id);
    if (old.length) await this.store.save();
    return old.length;
  }

  // ---- Version history ----

  private versionFile(id: string) {
    return path.join(this.config.versionsDir, id);
  }

  private async dropVersionFile(id: string) {
    await fs.promises.rm(this.versionFile(id), { force: true });
  }

  /**
   * Keeps the current bytes of a file as an older version. Uses a hard link when possible so nothing is copied.
   * Text files keep a long history and every file keeps its oldest copy, so you can always get back to the start.
   */
  async archiveVersion(rel: string, abs: string, reason: VersionRecord['reason'] = 'upload'): Promise<VersionRecord> {
    const st = await fs.promises.stat(abs);
    const id = newId();
    await fs.promises.mkdir(this.config.versionsDir, { recursive: true });
    await fs.promises.link(abs, this.versionFile(id)).catch(() => fs.promises.copyFile(abs, this.versionFile(id)));
    const record: VersionRecord = { id, path: rel, savedAt: st.mtimeMs, replacedAt: Date.now(), size: st.size, reason };
    if (kindOf(rel) === 'image') {
      record.photoExt = rel.slice(rel.lastIndexOf('.') + 1);
      record.photoNote = this.photoNote(rel, st);
    }
    const d = this.store.data;
    d.versions.push(record);
    const mine = d.versions.filter((v) => v.path === rel).sort((a, b) => b.replacedAt - a.replacedAt);
    const cap = isTextual(rel) ? MAX_TEXT_VERSIONS : MAX_VERSIONS_PER_FILE;
    if (mine.length > cap) {
      // Drop from the middle: the newest copies and the very first one always stay.
      const drop = mine.slice(cap - 1, mine.length - 1);
      for (const old of drop) await this.dropVersionFile(old.id);
      const gone = new Set(drop.map((v) => v.id));
      d.versions = d.versions.filter((v) => !gone.has(v.id));
    }
    return record;
  }

  /** Reads a text file for editing. Rejects anything that is not plain text or is too big to edit comfortably. */
  async readText(rel: string): Promise<{ text: string; rev: string; size: number; mtime: number }> {
    const target = await resolveSafe(this.root, rel);
    if (!target.stat?.isFile()) throw new HttpError(404, 'File not found');
    if (!isTextual(target.segments.at(-1)!)) throw new HttpError(415, 'This kind of file cannot be edited here');
    if (target.stat.size > MAX_EDIT_BYTES) throw new HttpError(413, 'This file is too big to edit here (limit 1 MB)');
    const buf = await fs.promises.readFile(target.abs);
    if (buf.includes(0)) throw new HttpError(415, 'This kind of file cannot be edited here');
    return { text: buf.toString('utf8'), rev: revOf(target.stat), size: target.stat.size, mtime: target.stat.mtimeMs };
  }

  /** Saves new text. The old copy is kept as a version, and `rev` stops one editor overwriting a change it has not seen. */
  async writeText(rel: string, text: string, rev: string, force = false): Promise<{ rev: string; size: number; mtime: number; changed: boolean }> {
    const target = await resolveSafe(this.root, rel);
    if (!target.stat?.isFile()) throw new HttpError(404, 'File not found');
    if (!isTextual(target.segments.at(-1)!)) throw new HttpError(415, 'This kind of file cannot be edited here');
    const bytes = Buffer.from(text, 'utf8');
    if (bytes.length > MAX_EDIT_BYTES) throw new HttpError(413, 'This file is too big to save here (limit 1 MB)');
    if (bytes.includes(0)) throw new HttpError(400, 'Text cannot contain null characters');
    return this.commitBytes(target, rel, bytes, rev, force);
  }

  /** Reads a Word file as simple HTML for the lite editor. */
  async readDocx(rel: string): Promise<WordPage & { rev: string; size: number; mtime: number }> {
    const target = await resolveSafe(this.root, rel);
    if (!target.stat?.isFile()) throw new HttpError(404, 'File not found');
    if (!isDocx(target.segments.at(-1)!)) throw new HttpError(415, 'This kind of file cannot be edited here');
    if (target.stat.size > MAX_DOCX_BYTES) throw new HttpError(413, 'This document is too big to edit here (limit 10 MB)');
    try {
      const page = await docxToHtml(await fs.promises.readFile(target.abs));
      return { ...page, rev: revOf(target.stat), size: target.stat.size, mtime: target.stat.mtimeMs };
    } catch {
      throw new HttpError(422, 'This Word file could not be read. It may be damaged or password protected.');
    }
  }

  /** Saves the lite editor's document back as a Word file. The previous file stays in version history. */
  async writeDocx(rel: string, doc: DocNode, rev: string, force = false): Promise<{ rev: string; size: number; mtime: number; changed: boolean }> {
    const target = await resolveSafe(this.root, rel);
    if (!target.stat?.isFile()) throw new HttpError(404, 'File not found');
    if (!isDocx(target.segments.at(-1)!)) throw new HttpError(415, 'This kind of file cannot be edited here');
    if (!force && revOf(target.stat) !== rev) throw new HttpError(409, 'This file was changed somewhere else since you opened it');
    let bytes: Buffer;
    try {
      bytes = await docToDocx(doc);
    } catch (err) {
      throw new HttpError(413, (err as Error).message);
    }
    return this.commitBytes(target, rel, bytes, rev, true);
  }

  private async commitBytes(
    target: Awaited<ReturnType<typeof resolveSafe>>,
    rel: string,
    bytes: Buffer,
    rev: string,
    force: boolean,
  ): Promise<{ rev: string; size: number; mtime: number; changed: boolean }> {
    if (!target.stat) throw new HttpError(404, 'File not found');
    if (!force && revOf(target.stat) !== rev) throw new HttpError(409, 'This file was changed somewhere else since you opened it');

    const current = await fs.promises.readFile(target.abs);
    if (current.equals(bytes)) return { rev: revOf(target.stat), size: target.stat.size, mtime: target.stat.mtimeMs, changed: false };

    const tmp = path.join(path.dirname(target.abs), `.save-${newId()}`);
    await fs.promises.writeFile(tmp, bytes, { mode: target.stat.mode & 0o777 });
    try {
      await this.archiveVersion(rel, target.abs, 'edit');
      await replaceFile(tmp, target.abs, bytes);
    } catch (err) {
      await fs.promises.rm(tmp, { force: true });
      throw err;
    }
    this.store.log('edit', rel);
    await this.store.save();
    const st = await fs.promises.stat(target.abs);
    return { rev: revOf(st), size: st.size, mtime: st.mtimeMs, changed: true };
  }

  async readVersionText(rel: string, id: string): Promise<string> {
    const { abs, record } = await this.versionPath(rel, id);
    if (record.size > MAX_EDIT_BYTES) throw new HttpError(413, 'That version is too big to compare here');
    const buf = await fs.promises.readFile(abs);
    if (buf.includes(0)) throw new HttpError(415, 'That version is not plain text');
    return buf.toString('utf8');
  }

  versionsFor(rel: string): VersionRecord[] {
    return this.store.data.versions.filter((v) => v.path === rel).sort((a, b) => b.replacedAt - a.replacedAt);
  }

  async versionPath(rel: string, id: string): Promise<{ abs: string; record: VersionRecord }> {
    const record = this.store.data.versions.find((v) => v.id === id && v.path === rel);
    if (!record || !(await exists(this.versionFile(id)))) throw new HttpError(404, 'That version is no longer available');
    return { abs: this.versionFile(id), record };
  }

  photoNote(rel: string, stat: fs.Stats) {
    const photo = this.versionsFor(rel)[0]?.nextPhoto;
    return photo?.rev === revOf(stat) ? photo.note : undefined;
  }

  async savePhoto(rel: string, draft: string, rev: string, ext: string, note: string) {
    const target = await resolveSafe(this.root, rel);
    if (!target.stat?.isFile() || revOf(target.stat) !== rev) throw new HttpError(409, 'The photo changed. Preview the new version before saving.');
    return this.installVersion(target, rel, draft, 'photo', ext, note);
  }

  async restoreVersion(rel: string, id: string) {
    const target = await resolveSafe(this.root, rel);
    if (!target.stat?.isFile()) throw new HttpError(404, 'File not found');
    const { abs, record } = await this.versionPath(rel, id);
    return (await this.installVersion(target, rel, abs, 'restore', record.photoExt, record.photoNote)).path;
  }

  private async installVersion(target: Resolved, rel: string, source: string, reason: 'photo' | 'restore', ext?: string, note?: string) {
    const to = ext && extOf(rel) !== ext.toLowerCase() ? withExtension(rel, ext) : rel;
    const dest = await resolveSafe(this.root, to);
    if (to !== rel && (dest.stat || this.versionsFor(to).length)) {
      throw new HttpError(409, `The name ${baseOf(to)} is already in use. Rename the photo first.`);
    }
    // Copy first: archiving the current file may push the oldest version out, which could be this one.
    const tmp = path.join(path.dirname(target.abs), `.restore-${newId()}`);
    await fs.promises.copyFile(source, tmp);
    let previous: VersionRecord;
    try {
      const current = await resolveSafe(this.root, rel);
      if (!current.stat?.isFile() || !target.stat || revOf(current.stat) !== revOf(target.stat)) {
        throw new HttpError(409, 'This file changed. Open it again to continue.');
      }
      previous = await this.archiveVersion(rel, target.abs, reason);
      try {
        if (to === rel) await fs.promises.rename(tmp, target.abs);
        else {
          await fs.promises.copyFile(tmp, dest.abs, fs.constants.COPYFILE_EXCL);
          try {
            await fs.promises.unlink(target.abs);
          } catch (error) {
            await fs.promises.unlink(dest.abs);
            throw error;
          }
          for (const share of this.store.data.shares) {
            if (share.path === rel) share.photoAliases = [...new Set([...(share.photoAliases ?? []), baseOf(rel)])];
          }
          for (const v of this.versionsFor(rel)) v.photoExt ??= extOf(rel);
          this.followMove(rel, to);
        }
      } catch (error) {
        await this.deleteVersion(rel, previous.id);
        throw error;
      }
      if (note) previous.nextPhoto = { rev: revOf(await fs.promises.stat(dest.abs)), note };
    } finally {
      await fs.promises.rm(tmp, { force: true });
    }
    this.store.log(reason === 'photo' ? 'edit' : 'restore-version', to, note);
    await this.store.save();
    return { path: to, previous: previous.id, rev: previous.nextPhoto?.rev };
  }

  async deleteVersion(rel: string, id: string): Promise<void> {
    await this.dropVersionFile(id);
    this.store.data.versions = this.store.data.versions.filter((v) => !(v.id === id && v.path === rel));
    await this.store.save();
  }
}
