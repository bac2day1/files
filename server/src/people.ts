import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import type { FastifyInstance } from 'fastify';
import type { Config } from './config.js';
import { picture } from './convert.js';
import type { Detection } from './faceWorker.js';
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

  run(config: Config, rel: string, rev: string) {
    const next = this.queue.then(async () => {
      const { abs, stat } = await resolveSafe(config.filesDir, rel);
      if (!stat?.isFile() || revOf(stat) !== rev) throw new HttpError(409, 'Picture changed');
      const image = await picture(abs, stat, rel);
      const { data, info: { width, height } } = await image.resize(1280, 1280, { fit: 'inside', withoutEnlargement: true })
        .removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
      if (Math.min(width, height) < 32) return [];
      clearTimeout(this.idle);
      const worker = this.worker ??= new Worker(new URL(import.meta.url.endsWith('.ts') ? './faceWorker.ts' : './faceWorker.js', import.meta.url), { execArgv: [] });
      try {
        return await new Promise<Detection[]>((resolve, reject) => {
          worker.once('error', (cause) => reject(new DetectorError('Cannot start face recognition', { cause })));
          worker.once('exit', () => reject(new DetectorError('Face worker stopped')));
          worker.once('message', (result: { faces: Detection[] } | { error: string }) =>
            'error' in result ? reject(new Error(result.error)) : resolve(result.faces));
          worker.postMessage({ data, width, height });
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
    `);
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
    const moved = new Map<string, string>();
    const stale = new Set<string>();
    for (const row of old) {
      const rel = String(row.path);
      if (current.get(rel) === row.rev) {
        if (!force && !requested.has(rel)) current.delete(rel);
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
        if (!force && !requested.has(rel)) current.delete(rel);
      }
    }
    for (const rel of stale) remove.run(rel);
    if (changed) this.changed();
    const addImage = this.db.prepare(`INSERT INTO images VALUES(?,?,?) ON CONFLICT(path) DO UPDATE SET failed=excluded.failed WHERE images.rev=excluded.rev`);
    const addFace = this.db.prepare('INSERT INTO faces(id,path,descriptor,crop) VALUES(?,?,?,?)');
    const reviewed = this.db.prepare('SELECT descriptor FROM faces WHERE path=? AND (person IS NOT NULL OR ignored=1)');
    const removeUnknown = this.db.prepare('DELETE FROM faces WHERE path=? AND person IS NULL AND ignored=0');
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
        if (force || requested.has(rel)) {
          // Retain reviewed crops and decisions. Only replace unreviewed detections.
          removeUnknown.run(rel);
          for (const { descriptor } of reviewed.all(rel)) {
            if (!(descriptor instanceof Uint8Array)) continue;
            const example = vector(descriptor);
            let best = 0.52, index = -1;
            for (const [i, face] of faces.entries()) {
              const score = distance(face.descriptor, example);
              if (score < best) { best = score; index = i; }
            }
            if (index >= 0) faces.splice(index, 1);
          }
        }
        for (const { descriptor, crop } of faces) addFace.run(randomUUID(), rel, Buffer.from(descriptor.buffer, descriptor.byteOffset, descriptor.byteLength), crop);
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

  list(rel: string | undefined, filter: string, offset: number) {
    const people = this.db.prepare(`SELECT p.id, p.name, COUNT(DISTINCT f.path) AS photos, MIN(f.id) AS cover
      FROM people p LEFT JOIN faces f ON f.person=p.id GROUP BY p.id ORDER BY p.name`).all();
    const counts = this.db.prepare(`SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE person IS NULL AND ignored=0) AS unknown,
      COUNT(*) FILTER (WHERE ignored=1) AS ignored FROM faces`).get();
    const scanning = !!(this.running || this.timer);
    const failed = this.db.prepare('SELECT COUNT(*) AS count FROM images WHERE failed=1').get()!.count;
    const where = rel ? 'path=?' : filter === 'unknown' ? 'person IS NULL AND ignored=0' : filter === 'ignored' ? 'ignored=1' : 'person=?';
    const args = rel ? [rel] : filter === 'unknown' || filter === 'ignored' ? [] : [filter];
    const rows = this.db.prepare(`SELECT id,path,person,ignored,descriptor FROM faces WHERE ${where} ORDER BY path,id LIMIT 61 OFFSET ?`).all(...args, offset);
    const samples = new Map<string, Float32Array[]>();
    if (rows.some((row) => !row.person && !row.ignored)) {
      const examples = this.db.prepare(`SELECT person,descriptor FROM (
        SELECT person,descriptor,row_number() OVER (PARTITION BY person ORDER BY rowid DESC) AS n FROM faces WHERE person IS NOT NULL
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
      suggested: !face.person && !face.ignored && descriptor instanceof Uint8Array ? suggestion(vector(descriptor), samples) : undefined,
    }));
    return { people, counts, faces, more: rows.length > 60, scanning, remaining: this.remaining, failed, error: this.error,
      unsupported: rel && !supported(rel), unreadable: rel && !!this.db.prepare('SELECT failed FROM images WHERE path=?').get(rel)?.failed };
  }

  crop(id: string) {
    const bytes = this.db.prepare('SELECT crop FROM faces WHERE id=?').get(id)?.crop;
    if (!(bytes instanceof Uint8Array)) throw new HttpError(404, 'Face no longer available');
    return Buffer.from(bytes);
  }

  async update(input: { action?: string; face?: string; person?: string; name?: string; path?: string }) {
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
    if (action === 'create' || action === 'rename') {
      if (!label || label.length > 80 || /[\x00-\x1f]/.test(label)) throw new HttpError(400, 'Use a name of 1 to 80 characters');
      const exists = this.db.prepare('SELECT id FROM people WHERE name=?').get(label);
      if (exists && (action !== 'rename' || exists.id !== person)) throw new HttpError(409, 'That name already exists. Choose the existing person.');
    }
    if (action === 'rename' || action === 'forget' || action === 'assign') {
      if (typeof person !== 'string' || !this.db.prepare('SELECT 1 FROM people WHERE id=?').get(person)) throw new HttpError(404, 'Person not found');
      if (action === 'rename') this.db.prepare('UPDATE people SET name=? WHERE id=?').run(label, person);
      if (action === 'forget') this.db.prepare('DELETE FROM people WHERE id=?').run(person);
    }
    if (action === 'create' || action === 'assign' || action === 'ignore' || action === 'reset') {
      if (typeof face !== 'string' || !this.db.prepare('SELECT 1 FROM faces WHERE id=?').get(face)) throw new HttpError(404, 'Face not found');
      const id = action === 'create' ? randomUUID() : action === 'assign' ? person : null;
      if (action === 'create') this.db.prepare('INSERT INTO people VALUES(?,?)').run(id!, label);
      this.db.prepare('UPDATE faces SET person=?, ignored=? WHERE id=?').run(id ?? null, Number(action === 'ignore'), face);
    } else if (action !== 'rename' && action !== 'forget') throw new HttpError(400, 'Choose how to review this face');
    this.changed();
  }
}

export function registerPeople(api: FastifyInstance) {
  api.get<{ Querystring: { path?: string; filter?: string; offset?: string } }>('/api/photos/people', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const { config, people } = currentTenant();
    const { path: rel, filter = 'unknown', offset = '0' } = req.query;
    if (!/^\d{1,8}$/.test(offset) || typeof filter !== 'string') throw new HttpError(400, 'Invalid people filter');
    if (rel !== undefined && !(await resolveSafe(config.filesDir, rel)).stat?.isFile()) throw new HttpError(404, 'Picture not found');
    return people.list(rel, filter, Number(offset));
  });
  api.get<{ Params: { id: string } }>('/api/photos/people/:id', async (req, reply) =>
    reply.header('Cache-Control', 'private, no-store').type('image/webp').send(currentTenant().people.crop(req.params.id)));
  api.post<{ Body: Parameters<People['update']>[0] }>('/api/photos/people', async (req) => {
    await currentTenant().people.update(req.body ?? {});
    return { ok: true };
  });
}
