import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Config } from './config.js';
import type { Store, TrashItem, VersionRecord } from './db.js';
import { docToDocx, docxToHtml, type DocNode, type WordPage } from './docx.js';
import { isDocx, isTextual, kindOf } from './kinds.js';
import { HttpError, cleanSegments, dirSize, extOf, resolveSafe, type Resolved } from './paths.js';
import { baseOf, exists, isInside, moveAcross, parentOf, rebase, sameBytes, uniqueName } from './tree.js';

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

export interface TidyReport {
  /** Version records that would be (or were) removed, with their stored copies. */
  records: number;
  /** Stored copies that no record points to. */
  strays: number;
  bytes: number;
  /** Saved copies that stay. */
  kept: number;
  reasons: { trash: number; fileGone: number; missing: number; same: number; orphaned: number };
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
    for (const v of d.versions) if (!v.trashId) v.path = rebase(v.path, from, to);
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
    // Earlier copies go to Trash with the file, so a new file with the same name starts with a clean history.
    for (const v of d.versions) if (!v.trashId && isInside(v.path, itemPath)) v.trashId = id;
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

  async restore(id: string, versionId?: string): Promise<{ path: string }> {
    const d = this.store.data;
    const item = d.trash.find((t) => t.id === id);
    if (!item) throw new HttpError(404, 'That item is no longer in Trash');
    if (versionId && (item.type !== 'file' || !this.trashVersions(id).some((v) => v.id === versionId))) {
      throw new HttpError(404, 'That version is no longer available');
    }
    const src = path.join(this.config.trashDir, id, 'item');
    if (!(await exists(src))) {
      await this.dropTrashed(id);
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
    // The history follows the item to wherever it landed, even under a "(restored)" name.
    const home = d.versions.filter((v) => v.trashId === id);
    const stale = d.versions.filter((v) => !v.trashId && isInside(v.path, restored));
    for (const v of stale) await this.dropVersionFile(v.id);
    d.versions = d.versions.filter((v) => !stale.includes(v));
    for (const v of home) {
      v.path = rebase(v.path, item.path, restored);
      delete v.trashId;
    }
    this.store.log('restore', restored);
    await this.store.save();
    if (versionId) return { path: await this.restoreVersion(restored, versionId) };
    return { path: restored };
  }

  /** Earlier copies of a file in Trash, newest first. For a folder, everything kept for the files inside it. */
  trashVersions(id: string): VersionRecord[] {
    return this.store.data.versions.filter((v) => v.trashId === id).sort((a, b) => b.replacedAt - a.replacedAt);
  }

  async trashVersionPath(id: string, versionId: string): Promise<{ abs: string; record: VersionRecord; item: TrashItem }> {
    const item = this.store.data.trash.find((t) => t.id === id);
    const record = item?.type === 'file' ? this.trashVersions(id).find((v) => v.id === versionId) : undefined;
    if (!item || !record || !(await exists(this.versionFile(versionId)))) throw new HttpError(404, 'That version is no longer available');
    return { abs: this.versionFile(versionId), record, item };
  }

  private async dropTrashed(id: string) {
    const d = this.store.data;
    for (const v of d.versions.filter((v) => v.trashId === id)) await this.dropVersionFile(v.id);
    d.versions = d.versions.filter((v) => v.trashId !== id);
  }

  async purge(id: string): Promise<void> {
    const d = this.store.data;
    const item = d.trash.find((t) => t.id === id);
    if (!item) return;
    await fs.promises.rm(path.join(this.config.trashDir, id), { recursive: true, force: true });
    d.trash = d.trash.filter((t) => t.id !== id);
    // Deleting for good takes the item's history with it, and only its own.
    await this.dropTrashed(id);
  }

  /**
   * Keeps the versions folder honest: hands older history to the Trash item it belongs to, and removes
   * records with no bytes, history for files that vanished outside the app, and bytes with no record.
   */
  async tidyVersions({ dryRun = false, graceMs = 7 * 24 * 3600 * 1000, now = Date.now(), identical = false } = {}): Promise<TidyReport> {
    const d = this.store.data;
    const onDisk = (rel: string) => exists(path.join(this.root, ...rel.split('/')));
    const rootThere = await exists(this.root);

    // History saved before Trash owned it: adopt it when nothing lives at that path any more.
    const newestFirst = [...d.trash].sort((a, b) => b.deletedAt - a.deletedAt);
    const adopted = new Map<string, string>();
    if (rootThere) {
      for (const v of d.versions) {
        if (v.trashId) continue;
        const owner = newestFirst.find((t) => isInside(v.path, t.path));
        if (owner && !(await onDisk(v.path))) adopted.set(v.id, owner.id);
      }
    }

    const trashIds = new Set(d.trash.map((t) => t.id));
    const doomed = new Map<string, 'trash' | 'missing' | 'file gone' | 'same' | 'orphaned'>();
    for (const v of d.versions) {
      const owner = v.trashId ?? adopted.get(v.id);
      // Left behind by a restore that went back past it and was interrupted before the cleanup finished.
      if (v.orphaned) doomed.set(v.id, 'orphaned');
      else if (owner) {
        if (!trashIds.has(owner)) doomed.set(v.id, 'trash');
      } else if (rootThere && v.replacedAt <= now - graceMs && !(await onDisk(v.path))) {
        // Only trusted when the files folder itself is there.
        doomed.set(v.id, 'file gone');
      }
      if (!doomed.has(v.id) && !(await exists(this.versionFile(v.id)))) doomed.set(v.id, 'missing');
      // A copy saved by an upload that sent the very same bytes keeps nothing the current file lacks.
      else if (identical && !doomed.has(v.id) && !owner && (v.reason === 'upload' || !v.reason) && (await sameBytes(this.versionFile(v.id), path.join(this.root, ...v.path.split('/'))))) {
        doomed.set(v.id, 'same');
      }
    }

    const known = new Set(d.versions.map((v) => v.id));
    const strays: string[] = [];
    for (const name of await fs.promises.readdir(this.config.versionsDir).catch(() => [] as string[])) {
      if (known.has(name)) continue;
      const st = await fs.promises.stat(path.join(this.config.versionsDir, name)).catch(() => null);
      // A copy that is only minutes old may still be getting its record.
      if (st?.isFile() && st.ctimeMs < now - 3600 * 1000) strays.push(name);
    }

    let bytes = 0;
    for (const id of [...doomed.keys(), ...strays]) bytes += (await fs.promises.stat(this.versionFile(id)).catch(() => null))?.size ?? 0;
    const report: TidyReport = {
      records: doomed.size,
      strays: strays.length,
      bytes,
      kept: d.versions.length - doomed.size,
      reasons: { trash: 0, fileGone: 0, missing: 0, same: 0, orphaned: 0 },
    };
    for (const why of doomed.values()) report.reasons[why === 'file gone' ? 'fileGone' : why]++;
    if (dryRun) return report;

    for (const v of d.versions) {
      const owner = adopted.get(v.id);
      if (owner) v.trashId = owner;
    }
    for (const id of [...doomed.keys(), ...strays]) await this.dropVersionFile(id);
    d.versions = d.versions.filter((v) => !doomed.has(v.id));
    if (doomed.size || adopted.size) await this.store.save();
    return report;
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
    const mine = d.versions.filter((v) => !v.trashId && v.path === rel).sort((a, b) => b.replacedAt - a.replacedAt);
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

  /** Version history of a file, newest first. Copies being removed by a restore are already hidden. */
  versionsFor(rel: string): VersionRecord[] {
    return this.store.data.versions.filter((v) => !v.trashId && !v.orphaned && v.path === rel).sort((a, b) => b.replacedAt - a.replacedAt);
  }

  async versionPath(rel: string, id: string): Promise<{ abs: string; record: VersionRecord }> {
    const record = this.store.data.versions.find((v) => v.id === id && v.path === rel && !v.trashId && !v.orphaned);
    if (!record || !(await exists(this.versionFile(id)))) throw new HttpError(404, 'That version is no longer available');
    return { abs: this.versionFile(id), record };
  }

  photoNote(rel: string, stat: fs.Stats) {
    const photo = this.versionsFor(rel)[0]?.nextPhoto;
    return photo?.rev === revOf(stat) ? photo.note : undefined;
  }

  async savePhoto(rel: string, draft: string, rev: string, ext: string, note: string) {
    const target = await resolveSafe(this.root, rel);
    if (!target.stat?.isFile() || revOf(target.stat) !== rev) throw new HttpError(409, 'The photo changed. Your newer file was not overwritten.');
    const saved = await this.installVersion(target, rel, draft, 'photo', ext, note);
    // A saved edit always keeps the file it replaced.
    return { ...saved, previous: saved.previous! };
  }

  /** Makes an uploaded picture the newest version of an existing photo. The file type may change, and the history follows the photo. */
  async mergeUpload(rel: string, source: string, ext: string) {
    const target = await resolveSafe(this.root, rel);
    if (!target.stat?.isFile()) throw new HttpError(404, 'The photo to merge into is gone');
    return this.installVersion(target, rel, source, 'upload', ext);
  }

  /**
   * Goes back to an earlier version: it becomes the current file and the history is cut off there.
   * The file it replaces and every version newer than the one restored are deleted, and no new version is made.
   */
  async restoreVersion(rel: string, id: string) {
    const target = await resolveSafe(this.root, rel);
    if (!target.stat?.isFile()) throw new HttpError(404, 'File not found');
    const { abs, record } = await this.versionPath(rel, id);
    const history = this.versionsFor(rel);
    const orphans = history.slice(0, history.findIndex((v) => v.id === id) + 1);
    return (await this.installVersion(target, rel, abs, 'restore', record.photoExt, record.photoNote, orphans)).path;
  }

  /** Removes the records (and stored copies) that a restore has marked as no longer part of any history. */
  private async dropOrphans() {
    const d = this.store.data;
    const gone = d.versions.filter((v) => v.orphaned);
    for (const v of gone) await this.dropVersionFile(v.id);
    d.versions = d.versions.filter((v) => !v.orphaned);
    if (gone.length) await this.store.save();
  }

  private async installVersion(target: Resolved, rel: string, source: string, reason: 'photo' | 'restore' | 'upload', ext?: string, note?: string, rewind?: VersionRecord[]) {
    const to = ext && extOf(rel) !== ext.toLowerCase() ? withExtension(rel, ext) : rel;
    const dest = await resolveSafe(this.root, to);
    if (to !== rel && (dest.stat || this.versionsFor(to).length)) {
      throw new HttpError(409, `The name ${baseOf(to)} is already in use. Rename the photo first.`);
    }
    // Copy first: archiving the current file may push the oldest version out, which could be this one.
    const tmp = path.join(path.dirname(target.abs), `.restore-${newId()}`);
    await fs.promises.copyFile(source, tmp);
    let previous: VersionRecord | undefined;
    try {
      const current = await resolveSafe(this.root, rel);
      if (!current.stat?.isFile() || !target.stat || revOf(current.stat) !== revOf(target.stat)) {
        throw new HttpError(409, 'This file changed. Open it again to continue.');
      }
      if (!rewind) previous = await this.archiveVersion(rel, target.abs, reason);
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
        if (previous) await this.deleteVersion(rel, previous.id);
        throw error;
      }
      if (note) {
        const photo = { rev: revOf(await fs.promises.stat(dest.abs)), note };
        if (previous) previous.nextPhoto = photo;
        // Going back: the note that described the restored copy now describes the current file.
        else if (rewind) {
          const doomed = new Set(rewind);
          const kept = this.versionsFor(to).find((v) => !doomed.has(v));
          if (kept) kept.nextPhoto = photo;
        }
      }
      for (const v of rewind ?? []) v.orphaned = true;
    } finally {
      await fs.promises.rm(tmp, { force: true });
    }
    this.store.log(reason === 'photo' ? 'edit' : reason === 'upload' ? 'replace' : 'restore-version', to, note);
    await this.store.save();
    await this.dropOrphans();
    return { path: to, previous: previous?.id, rev: previous?.nextPhoto?.rev };
  }

  async deleteVersion(rel: string, id: string): Promise<void> {
    await this.dropVersionFile(id);
    this.store.data.versions = this.store.data.versions.filter((v) => !(v.id === id && v.path === rel));
    await this.store.save();
  }
}
