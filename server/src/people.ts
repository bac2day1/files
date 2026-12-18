import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import type { FastifyInstance } from 'fastify';
import type { Sharp } from 'sharp';
import type { Config } from './config.js';
import { previewPicture } from './convert.js';
import type { Detection, FaceMark } from './faceWorker.js';
import { kindOf } from './kinds.js';
import { revOf } from './library.js';
import { extOf, HttpError, resolveSafe } from './paths.js';
import { currentTenant } from './tenants.js';
import { walkFiles } from './tree.js';

class DetectorError extends Error {}

// One shared worker, one image at a time. Only pixels go in, never paths or names.
export class FaceDetector {
  private worker?: Worker;
  private queue: Promise<void> = Promise.resolve();
  private idle?: NodeJS.Timeout;

  run(config: Config, rel: string, rev: string, mark?: FaceMark) {
    return this.enqueue(async () => {
      const { abs, stat } = await resolveSafe(config.filesDir, rel);
      if (!stat?.isFile() || revOf(stat) !== rev) throw new HttpError(409, 'Picture changed');
      return previewPicture(abs, stat, rel, 1280);
    }, mark);
  }

  /** Detects faces in an in-memory image (already oriented), returning descriptors, landmarks and normalized positions. */
  inspect(image: Sharp, size = 1280) {
    return this.enqueue(async () => image.clone().resize(size, size, { fit: 'inside', withoutEnlargement: true }), undefined, true);
  }

  private enqueue(load: () => Promise<Sharp>, mark?: FaceMark, measure = false) {
    const next = this.queue.then(async () => {
      const image = await load();
      const { data, info: { width, height } } = await image
        .removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
      if (!mark && Math.min(width, height) < 32) return [];
      clearTimeout(this.idle);
      const worker = this.worker ??= new Worker(new URL(import.meta.url.endsWith('.ts') ? './faceWorker.ts' : './faceWorker.js', import.meta.url), { execArgv: [] });
      try {
        return await new Promise<Detection[]>((resolve, reject) => {
          worker.once('error', (cause) => reject(new DetectorError('Cannot start face recognition', { cause })));
          worker.once('exit', () => reject(new DetectorError('Face worker stopped')));
          worker.once('message', (result: { faces: Detection[] } | { error: string }) =>
            'error' in result ? reject(new Error(result.error)) : resolve(result.faces));
          worker.postMessage({ data, width, height, mark, measure });
        });
      } catch (err) {
        this.worker = undefined;
        await worker.terminate();
        throw err;
      } finally {
        worker.removeAllListeners('message');
        worker.removeAllListeners('error');
        worker.removeAllListeners('exit');
        this.idle = setTimeout(() => void this.stop(), 60_000);
        this.idle.unref();
      }
    });
    this.queue = next.then(() => {}, () => {});
    return next;
  }

  async stop() {
    clearTimeout(this.idle);
    const worker = this.worker;
    this.worker = undefined;
    await worker?.terminate();
  }
}

const supported = (name: string) => kindOf(name) === 'image' && !['svg', 'ico'].includes(extOf(name));
const vector = (bytes: Uint8Array) => new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
const sameSpot = (mark: FaceMark, other: FaceMark, aspect: number) =>
  Math.hypot(mark.x - other.x, (mark.y - other.y) / aspect) < 0.7 * Math.min(mark.radius, other.radius);

function distance(input: Float32Array, example: Float32Array) {
  let sum = 0;
  for (let i = 0; i < input.length; i++) sum += (input[i]! - example[i]!) ** 2;
  return Math.sqrt(sum);
}

function suggestion(input: Float32Array, samples: Map<string, Float32Array[]>) {
  let best = Infinity, next = Infinity, id: string | undefined;
  for (const [person, examples] of samples) {
    let closest = Infinity;
    for (const example of examples) closest = Math.min(closest, distance(input, example));
    if (closest < best) {
      next = best;
      best = closest;
      id = person;
    } else next = Math.min(next, closest);
  }
  // Do not suggest ambiguous lookalikes. Only explicit confirmations become examples.
  return best < 0.52 && next - best > 0.045 ? id : undefined;
}

export class People {
  private db: DatabaseSync;
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private dirty = false;
  private closed = false;
  private remaining = 0;
  private error = '';
  private rescanAll = false;
  private requested = new Set<string>();

  constructor(private config: Config, private detector: FaceDetector, private changed: () => void) {
    const file = path.join(path.dirname(config.dbPath), 'people.sqlite');
    fs.closeSync(fs.openSync(file, 'a', 0o600));
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS people(id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE);
      CREATE TABLE IF NOT EXISTS images(path TEXT PRIMARY KEY, rev TEXT NOT NULL, failed INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS revision ON images(rev);
      CREATE TABLE IF NOT EXISTS faces(
        id TEXT PRIMARY KEY, path TEXT NOT NULL REFERENCES images(path) ON DELETE CASCADE ON UPDATE CASCADE,
        person TEXT REFERENCES people(id) ON DELETE SET NULL, ignored INTEGER NOT NULL DEFAULT 0,
        descriptor BLOB NOT NULL, crop BLOB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS by_photo ON faces(path);
      CREATE INDEX IF NOT EXISTS by_person ON faces(person);
      CREATE TABLE IF NOT EXISTS covers(
        person TEXT PRIMARY KEY REFERENCES people(id) ON DELETE CASCADE,
        face TEXT NOT NULL REFERENCES faces(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS face_positions(
        face TEXT PRIMARY KEY REFERENCES faces(id) ON DELETE CASCADE,
        x REAL, y REAL, radius REAL
      );
      CREATE TABLE IF NOT EXISTS manual_faces(
        face TEXT PRIMARY KEY REFERENCES faces(id) ON DELETE CASCADE, aspect REAL NOT NULL
      );
      CREATE TABLE IF NOT EXISTS face_ref_pref(
        face TEXT PRIMARY KEY REFERENCES faces(id) ON DELETE CASCADE, pref TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ignored_order(
        sequence INTEGER PRIMARY KEY, face TEXT NOT NULL UNIQUE REFERENCES faces(id) ON DELETE CASCADE
      );
      CREATE TRIGGER IF NOT EXISTS track_ignored AFTER UPDATE OF ignored ON faces BEGIN
        DELETE FROM ignored_order WHERE face=NEW.id;
        INSERT INTO ignored_order(face) SELECT NEW.id WHERE NEW.ignored=1;
      END;
      CREATE TABLE IF NOT EXISTS tag_log(
        sequence INTEGER PRIMARY KEY AUTOINCREMENT, person TEXT NOT NULL UNIQUE REFERENCES people(id) ON DELETE CASCADE
      );
      CREATE TRIGGER IF NOT EXISTS track_tagged_insert AFTER INSERT ON faces WHEN NEW.person IS NOT NULL BEGIN
        INSERT OR REPLACE INTO tag_log(person) VALUES(NEW.person);
      END;
      CREATE TRIGGER IF NOT EXISTS track_tagged AFTER UPDATE OF person ON faces WHEN NEW.person IS NOT NULL BEGIN
        INSERT OR REPLACE INTO tag_log(person) VALUES(NEW.person);
      END;
    `);
    // Libraries tagged before recents were tracked start with their latest tags.
    if (!this.db.prepare('SELECT 1 FROM tag_log').get()) {
      this.db.exec('INSERT INTO tag_log(person) SELECT person FROM faces WHERE person IS NOT NULL GROUP BY person ORDER BY MAX(rowid)');
    }
    this.schedule();
  }

  schedule(immediate = false) {
    if (this.closed) return;
    this.dirty = true;
    if (immediate && this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.running || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.dirty = false;
      this.error = '';
      this.running = this.scan().catch((err) => {
        console.error('People scan failed', err);
        this.error = 'Could not scan this library. Try again.';
      }).finally(() => {
        this.running = undefined;
        this.remaining = 0;
        if (this.dirty) this.schedule();
      });
    }, immediate ? 0 : 900);
    this.timer.unref();
  }

  async close() {
    this.closed = true;
    clearTimeout(this.timer);
    await this.running;
    this.db.close();
  }

  followEnhancement(from: string, rev: string, to: string, nextRev: string) {
    // Keep the user's original face references, not AI-generated likenesses, as matching examples.
    this.db.prepare(`UPDATE OR IGNORE images SET path=?,rev=? WHERE path=? AND rev=?`).run(to, nextRev, from, rev);
  }

  private async scan() {
    const force = this.rescanAll;
    const requested = this.requested;
    this.rescanAll = false;
    this.requested = new Set();
    const files = await walkFiles(this.config.filesDir, { maxFiles: 200_000 });
    const current = new Map(files.filter((f) => supported(f.rel)).map((f) => [f.rel, revOf({ ...f, mtimeMs: f.mtime })]));
    const old = this.db.prepare('SELECT path, rev FROM images').all();
    // Older scans saved crops but not coordinates. Backfill once, without replacing any faces.
    const missing = new Set(this.db.prepare(`SELECT DISTINCT path FROM faces
      LEFT JOIN face_positions ON face=faces.id WHERE face IS NULL`).all().map((row) => String(row.path)));
    const moved = new Map<string, string>();
    const stale = new Set<string>();
    for (const row of old) {
      const rel = String(row.path);
      if (current.get(rel) === row.rev) {
        if (!force && !requested.has(rel) && !missing.has(rel)) current.delete(rel);
      }
      else {
        moved.set(String(row.rev), rel);
        stale.add(rel);
      }
    }
    const changed = stale.size > 0;
    const remove = this.db.prepare('DELETE FROM images WHERE path=?');
    const rename = this.db.prepare('UPDATE images SET path=? WHERE path=?');
    const exists = this.db.prepare('SELECT 1 FROM images WHERE path=?');
    for (const [rel, rev] of current) {
      const from = moved.get(rev);
      if (from && !exists.get(rel)) {
        rename.run(rel, from);
        stale.delete(from);
        moved.delete(rev);
        if (!force && !requested.has(rel) && !missing.has(from)) current.delete(rel);
      }
    }
    for (const rel of stale) remove.run(rel);
    if (changed) this.changed();
    const addImage = this.db.prepare(`INSERT INTO images VALUES(?,?,?) ON CONFLICT(path) DO UPDATE SET failed=excluded.failed WHERE images.rev=excluded.rev`);
    const addFace = this.db.prepare('INSERT INTO faces(id,path,descriptor,crop) VALUES(?,?,?,?)');
    const savedFaces = this.db.prepare(`SELECT id,descriptor,crop,aspect,x,y,radius FROM faces
      LEFT JOIN manual_faces ON manual_faces.face=faces.id LEFT JOIN face_positions USING(face)
      WHERE path=? ORDER BY aspect IS NULL`);
    const position = this.db.prepare('INSERT OR REPLACE INTO face_positions(face,x,y,radius) VALUES(?,?,?,?)');
    const unmatched = this.db.prepare('INSERT OR IGNORE INTO face_positions(face) VALUES(?)');
    const removeUnknown = this.db.prepare(`DELETE FROM faces WHERE path=? AND person IS NULL AND ignored=0
      AND NOT EXISTS (SELECT 1 FROM manual_faces WHERE face=faces.id)`);
    this.remaining = current.size;
    const prioritized = [...requested, ...Array.from(current.keys()).filter((rel) => !requested.has(rel))];
    for (const rel of prioritized) {
      if (this.closed) return;
      const rev = current.get(rel);
      if (!rev) continue;
      let faces: Detection[];
      try {
        faces = await this.detector.run(this.config, rel, rev);
      } catch (err) {
        if (err instanceof DetectorError) throw err;
        if (err instanceof HttpError && err.status === 409) this.dirty = true;
        else {
          console.error('Could not scan a picture for people', err);
          addImage.run(rel, rev, 1);
          // Leave failed scans for Retry rather than attempting them on every file change.
          this.db.prepare('INSERT OR IGNORE INTO face_positions(face) SELECT id FROM faces WHERE path=?').run(rel);
        }
        this.remaining--;
        continue;
      }
      const { stat } = await resolveSafe(this.config.filesDir, rel);
      if (!stat || revOf(stat) !== rev) {
        this.dirty = true;
        continue;
      }
      this.db.exec('BEGIN');
      try {
        if (!addImage.run(rel, rev, 0).changes) throw new Error('Picture changed during scan');
        const rescan = force || requested.has(rel);
        if (rescan) removeUnknown.run(rel);
        const saved = savedFaces.all(rel);
        for (const { id, descriptor, crop, aspect, x, y, radius } of saved) {
          if (typeof aspect === 'number') {
            const mark = { x: Number(x), y: Number(y), radius: Number(radius) };
            const index = faces.findIndex((f) => sameSpot(mark, f, aspect));
            if (index >= 0) faces.splice(index, 1);
            continue;
          }
          if (typeof id !== 'string' || !(descriptor instanceof Uint8Array) || !(crop instanceof Uint8Array)) throw new Error('Invalid saved face');
          const example = vector(descriptor);
          let best = Infinity, next = Infinity, index = -1;
          for (const [i, face] of faces.entries()) {
            if (Buffer.compare(crop, face.crop) === 0) { best = 0; next = Infinity; index = i; break; }
            const score = distance(face.descriptor, example);
            if (score < best) { next = best; best = score; index = i; }
            else next = Math.min(next, score);
          }
          // A changed image may no longer have a clear match. Never guess a circle for a lookalike.
          if (best < 0.52) {
            const match = faces.splice(index, 1)[0]!;
            if (next - best > 0.045) {
              position.run(id, match.x, match.y, match.radius);
              continue;
            }
          }
          unmatched.run(id);
        }
        if (rescan || !saved.length) {
          for (const { descriptor, crop, x, y, radius } of faces) {
            const id = randomUUID();
            addFace.run(id, rel, Buffer.from(descriptor.buffer, descriptor.byteOffset, descriptor.byteLength), crop);
            position.run(id, x, y, radius);
          }
        }
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
      this.remaining--;
    }
  }

  labels() {
    const rows = this.db.prepare(`SELECT path, group_concat(name, ' ') AS names FROM faces JOIN people ON people.id=faces.person GROUP BY path`).all();
    return new Map(rows.map((r) => [String(r.path), String(r.names)]));
  }

  list(rel: string | undefined, filter: string, offset: number, selected: string[]) {
    // Use the full set of shared photos for both the cards and the paginated gallery.
    const selection = JSON.stringify(selected);
    const matching = !rel && filter === 'photos' && selected.length
      ? `SELECT path FROM faces WHERE person IN (SELECT value FROM json_each(?)) GROUP BY path HAVING COUNT(DISTINCT person)=?`
      : '';
    const args = matching ? [selection, selected.length] : [];
    const people = this.db.prepare(`SELECT p.id, p.name, COUNT(DISTINCT f.path) AS photos,
      ${matching ? `COUNT(DISTINCT f.path) FILTER (WHERE f.path IN (${matching})) AS together,` : ''}
      COALESCE(MAX(f.id) FILTER (WHERE f.id=c.face), MIN(f.id)) AS cover
      FROM people p LEFT JOIN faces f ON f.person=p.id LEFT JOIN covers c ON c.person=p.id
      GROUP BY p.id ORDER BY p.name`).all(...args);
    const counts = this.db.prepare(`SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE person IS NULL AND ignored=0) AS unknown,
      COUNT(*) FILTER (WHERE ignored=1) AS ignored, COUNT(DISTINCT path) FILTER (WHERE person IS NOT NULL) AS photos FROM faces`).get();
    const scanning = !!(this.running || this.timer);
    const failed = this.db.prepare('SELECT COUNT(*) AS count FROM images WHERE failed=1').get()!.count;
    const recent = this.db.prepare('SELECT person FROM tag_log ORDER BY sequence DESC LIMIT 5').all().map((r) => String(r.person));
    const status = { people, recent, counts, scanning, remaining: this.remaining, failed, error: this.error };
    if (!rel && filter === 'overview') return { ...status, faces: [], more: false };
    if (!rel && filter === 'photos') {
      const rows = this.db.prepare(`SELECT path, rev, group_concat(DISTINCT person) AS ids, COUNT(*) OVER () AS total
        FROM faces JOIN images USING(path) WHERE person IS NOT NULL ${matching ? `AND path IN (${matching})` : ''} GROUP BY path
        ORDER BY path LIMIT 60 OFFSET ?`).all(...args, offset);
      const positions = this.db.prepare(`SELECT person,x,y,radius FROM faces JOIN face_positions ON face=faces.id
        WHERE path=? AND radius IS NOT NULL AND person IN (SELECT value FROM json_each(?))`);
      const photos = rows.map(({ path, rev, ids }) => ({
        path, rev, people: String(ids).split(','),
        positions: selected.length ? positions.all(String(path), selection) : [],
      }));
      const total = Number(rows[0]?.total ?? 0);
      return { ...status, photos, total, faces: [], more: offset + photos.length < total };
    }
    if (!rel && filter === 'ignored') {
      // Older reviews only recorded the flag. Fall back to scan order for those faces.
      const rows = this.db.prepare(`SELECT id,path,person FROM faces LEFT JOIN ignored_order ON face=faces.id
        WHERE ignored=1 ORDER BY sequence DESC,faces.rowid DESC LIMIT 25`).all();
      return { ...status, faces: rows.map((face) => ({ ...face, ignored: true })), more: false };
    }
    const where = rel ? 'path=?' : filter === 'unknown' ? 'person IS NULL AND ignored=0' : 'person=?';
    const faceArgs = rel ? [rel] : filter === 'unknown' ? [] : [filter];
    const rows = this.db.prepare(`SELECT id,path,person,ignored,descriptor FROM faces WHERE ${where} ORDER BY path,id LIMIT 61 OFFSET ?`).all(...faceArgs, offset);
    const samples = new Map<string, Float32Array[]>();
    if (rows.some((row) => !row.person && !row.ignored)) {
      const examples = this.db.prepare(`SELECT person,descriptor FROM (
        SELECT person,descriptor,row_number() OVER (PARTITION BY person ORDER BY rowid DESC) AS n FROM faces WHERE person IS NOT NULL AND length(descriptor)>0
      ) WHERE n<=8`).all();
      for (const row of examples) {
        if (typeof row.person !== 'string' || !(row.descriptor instanceof Uint8Array)) continue;
        const set = samples.get(row.person) ?? [];
        set.push(vector(row.descriptor));
        samples.set(row.person, set);
      }
    }
    const faces = rows.slice(0, 60).map(({ descriptor, ...face }) => ({
      ...face, ignored: !!face.ignored,
      suggested: !face.person && !face.ignored && descriptor instanceof Uint8Array && descriptor.length ? suggestion(vector(descriptor), samples) : undefined,
    }));
    return { ...status, faces, more: rows.length > 60,
      unsupported: rel && !supported(rel), unreadable: rel && !!this.db.prepare('SELECT failed FROM images WHERE path=?').get(rel)?.failed };
  }

  /** Tagged faces of one photo that have a position. */
  facesIn(rel: string) {
    return this.db.prepare(`SELECT f.id, f.person, p.name, s.x, s.y, s.radius FROM faces f
      JOIN face_positions s ON s.face=f.id LEFT JOIN people p ON p.id=f.person
      WHERE f.path=? AND f.ignored=0 AND s.radius IS NOT NULL`).all(rel).map((r) => ({
      id: String(r.id), person: r.person ? String(r.person) : undefined, name: r.name ? String(r.name) : undefined,
      x: Number(r.x), y: Number(r.y), radius: Number(r.radius),
    }));
  }

  /** Faces of one person in other photos, largest first. Pinned ones lead and banned ones come last. */
  referenceCandidates(person: string, except: string) {
    return this.db.prepare(`SELECT f.id, f.path, s.x, s.y, s.radius, COALESCE(r.pref,'') AS pref FROM faces f
      JOIN face_positions s ON s.face=f.id LEFT JOIN face_ref_pref r ON r.face=f.id
      WHERE f.person=? AND f.ignored=0 AND f.path<>? AND s.radius IS NOT NULL
      ORDER BY (r.pref='pin') DESC, (r.pref='ban') ASC, s.radius DESC LIMIT 16`).all(person, except).map((r) => ({
      id: String(r.id), path: String(r.path), x: Number(r.x), y: Number(r.y), radius: Number(r.radius),
      pref: r.pref === 'pin' ? 'pin' as const : r.pref === 'ban' ? 'ban' as const : '' as const,
    }));
  }

  setReferencePref(face: unknown, pref: unknown) {
    if (typeof face !== 'string' || !this.db.prepare('SELECT 1 FROM faces WHERE id=? AND person IS NOT NULL').get(face)) throw new HttpError(404, 'Face not found');
    if (pref === 'auto') this.db.prepare('DELETE FROM face_ref_pref WHERE face=?').run(face);
    else if (pref === 'pin' || pref === 'ban') this.db.prepare('INSERT OR REPLACE INTO face_ref_pref VALUES(?,?)').run(face, pref);
    else throw new HttpError(400, 'Choose Use, Skip or Automatic.');
  }

  crop(id: string) {
    const bytes = this.db.prepare('SELECT crop FROM faces WHERE id=?').get(id)?.crop;
    if (!(bytes instanceof Uint8Array)) throw new HttpError(404, 'Face no longer available');
    return Buffer.from(bytes);
  }

  async update(input: { action?: string; face?: string; person?: string; name?: string; path?: string; target?: string; disposition?: string; rev?: string; mark?: FaceMark }) {
    const { action, face, person, name } = input;
    if (action === 'scan') {
      if (input.path !== undefined) {
        const target = await resolveSafe(this.config.filesDir, input.path);
        const rel = target.segments.join('/');
        if (!target.stat?.isFile() || !supported(rel)) throw new HttpError(400, 'Choose a supported photo to scan.');
        this.requested.add(rel);
      } else this.rescanAll = true;
      this.schedule(true);
      return;
    }
    if (action === 'retry') {
      for (const { path } of this.db.prepare('SELECT path FROM images WHERE failed=1').all()) this.requested.add(String(path));
      this.schedule(true);
      return;
    }
    const label = typeof name === 'string' ? name.trim() : '';
    const creating = action === 'create' || (action === 'mark' && person === undefined);
    if ((creating || action === 'rename') && (!label || label.length > 80 || /[\x00-\x1f]/.test(label))) {
      throw new HttpError(400, 'Use a name of 1 to 80 characters');
    }
    let manual: { rel: string; rev: string; detection: Detection; aspect: number } | undefined;
    if (action === 'mark') {
      const { mark, rev } = input;
      if (!mark || !Number.isFinite(mark.x) || !Number.isFinite(mark.y) || !Number.isFinite(mark.radius)
        || mark.x < 0 || mark.x > 1 || mark.y < 0 || mark.y > 1 || mark.radius <= 0 || mark.radius > 0.5) {
        throw new HttpError(400, 'Place the circle on the photo.');
      }
      const { stat, segments } = await resolveSafe(this.config.filesDir, input.path);
      const rel = segments.join('/');
      if (!stat?.isFile() || !supported(rel)) throw new HttpError(400, 'Choose a supported photo.');
      if (rev !== revOf(stat)) throw new HttpError(409, 'Photo changed. Reopen it to add a person.');
      const [detection] = await this.detector.run(this.config, rel, rev, { x: mark.x, y: mark.y, radius: mark.radius });
      if (!detection?.aspect) throw new HttpError(422, 'Could not read this part of the photo.');
      const now = await resolveSafe(this.config.filesDir, rel);
      if (!now.stat || revOf(now.stat) !== rev) throw new HttpError(409, 'Photo changed. Reopen it to add a person.');
      manual = { rel, rev, detection, aspect: detection.aspect };
    }
    if (creating || action === 'rename') {
      const exists = this.db.prepare('SELECT id FROM people WHERE name=?').get(label);
      if (exists && (action !== 'rename' || exists.id !== person)) throw new HttpError(409, 'That name already exists. Choose the existing person.');
    }
    const requirePerson = (id: string | undefined) => {
      if (typeof id !== 'string' || !this.db.prepare('SELECT 1 FROM people WHERE id=?').get(id)) throw new HttpError(404, 'Person not found');
      return id;
    };
    this.db.exec('BEGIN');
    try {
      if (manual) {
        const { rel, rev, detection, aspect } = manual;
        const { x, y, radius, crop, descriptor } = detection;
        const image = this.db.prepare('SELECT rev FROM images WHERE path=?').get(rel);
        if (image && image.rev !== rev) throw new HttpError(409, 'Photo changed. Wait for the scan to finish and try again.');
        if (!image) this.db.prepare('INSERT INTO images VALUES(?,?,0)').run(rel, rev);
        const nearby = this.db.prepare(`SELECT id,person,x,y,radius FROM faces JOIN face_positions ON face=faces.id
          WHERE path=? AND radius IS NOT NULL`).all(rel).filter((f) =>
          sameSpot(detection, { x: Number(f.x), y: Number(f.y), radius: Number(f.radius) }, aspect));
        if (nearby.some((f) => f.person)) throw new HttpError(409, 'Already tagged here. Use Change under People in this photo.');
        if (nearby.length > 1) throw new HttpError(409, 'Several faces are here. Make the circle smaller.');
        const id = creating ? randomUUID() : requirePerson(person);
        if (creating) this.db.prepare('INSERT INTO people VALUES(?,?)').run(id, label);
        const added = nearby[0] ? String(nearby[0].id) : randomUUID();
        // Node 22 binds an empty Buffer as NULL. Photo-only tags need a zero-byte BLOB.
        this.db.prepare(`INSERT INTO faces(id,path,person,descriptor,crop) VALUES(?,?,?,COALESCE(?,zeroblob(0)),?)
          ON CONFLICT(id) DO UPDATE SET person=excluded.person, ignored=0, descriptor=excluded.descriptor, crop=excluded.crop`)
          .run(added, rel, id, Buffer.from(descriptor.buffer, descriptor.byteOffset, descriptor.byteLength), crop);
        this.db.prepare('INSERT OR REPLACE INTO face_positions VALUES(?,?,?,?)').run(added, x, y, radius);
        this.db.prepare('INSERT OR REPLACE INTO manual_faces VALUES(?,?)').run(added, aspect);
        if (!image) {
          this.requested.add(rel);
          this.schedule(true);
        }
      } else if (action === 'rename') {
        const id = requirePerson(person);
        if (face !== undefined) {
          if (typeof face !== 'string' || !this.db.prepare('SELECT 1 FROM faces WHERE id=? AND person=?').get(face, id)) {
            throw new HttpError(400, 'Choose a face linked to this person.');
          }
          this.db.prepare('INSERT OR REPLACE INTO covers(person,face) VALUES(?,?)').run(id, face);
        }
        this.db.prepare('UPDATE people SET name=? WHERE id=?').run(label, id);
      } else if (action === 'merge' || action === 'forget') {
        const id = requirePerson(person);
        if (action === 'merge') {
          const target = requirePerson(input.target);
          if (target === id) throw new HttpError(400, 'Choose two different people.');
          this.db.prepare('UPDATE faces SET person=? WHERE person=?').run(target, id);
          this.db.prepare('INSERT OR IGNORE INTO covers(person,face) SELECT ?,face FROM covers WHERE person=?').run(target, id);
        } else {
          const disposition = input.disposition === undefined ? 'review' : input.disposition;
          if (disposition !== 'review' && disposition !== 'ignore') throw new HttpError(400, 'Choose Review or Ignored.');
          this.db.prepare('UPDATE faces SET person=NULL, ignored=? WHERE person=?').run(Number(disposition === 'ignore'), id);
        }
        this.db.prepare('DELETE FROM people WHERE id=?').run(id);
      } else if (action === 'create' || action === 'assign' || action === 'ignore' || action === 'reset') {
        if (typeof face !== 'string' || !this.db.prepare('SELECT 1 FROM faces WHERE id=?').get(face)) throw new HttpError(404, 'Face not found');
        const id = action === 'create' ? randomUUID() : action === 'assign' ? requirePerson(person) : null;
        if (action === 'create') this.db.prepare('INSERT INTO people VALUES(?,?)').run(id, label);
        this.db.prepare('DELETE FROM covers WHERE face=? AND person IS NOT ?').run(face, id);
        this.db.prepare('UPDATE faces SET person=?, ignored=? WHERE id=?').run(id, Number(action === 'ignore'), face);
      } else throw new HttpError(400, 'Choose how to review this face');
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    this.changed();
    if (manual) return { suggestions: manual.detection.descriptor.length > 0 };
  }
}

export function registerPeople(api: FastifyInstance) {
  api.get<{ Querystring: { path?: string; filter?: string; offset?: string; people?: string } }>('/api/photos/people', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const { config, people } = currentTenant();
    const { path: rel, filter = 'unknown', offset = '0', people: ids = '' } = req.query;
    if (!/^\d{1,8}$/.test(offset) || typeof filter !== 'string' || typeof ids !== 'string') throw new HttpError(400, 'Invalid people filter');
    const selected = ids ? [...new Set(ids.split(','))] : [];
    if (selected.some((id) => !/^[a-f0-9-]{36}$/.test(id))) throw new HttpError(400, 'Invalid person selection');
    if (rel !== undefined) {
      const { stat } = await resolveSafe(config.filesDir, rel);
      if (!stat?.isFile()) throw new HttpError(404, 'Picture not found');
      return { ...people.list(rel, filter, Number(offset), selected), rev: revOf(stat) };
    }
    return people.list(rel, filter, Number(offset), selected);
  });
  api.get<{ Params: { id: string } }>('/api/photos/people/:id', async (req, reply) =>
    reply.header('Cache-Control', 'private, no-store').type('image/webp').send(currentTenant().people.crop(req.params.id)));
  api.post<{ Body: Parameters<People['update']>[0] }>('/api/photos/people', async (req) => {
    const { people, live } = currentTenant();
    const result = await people.update(req.body ?? {});
    live.ping();
    return { ok: true, ...result };
  });
}
