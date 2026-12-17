import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Config } from './config.js';
import { Store, type PasskeyRecord, type UserRecord } from './db.js';
import { Library } from './library.js';
import { LiveHub } from './live.js';
import { PhotoMetadata } from './photoMetadata.js';
import { FaceDetector, People } from './people.js';
import { SearchIndex } from './search.js';
import { StatsStore } from './stats.js';

export const sha256 = (v: string) => crypto.createHash('sha256').update(v).digest('hex');

/** One person's private workspace: their own folder, trash, history, links, search index and passkeys. */
export interface Tenant {
  id: string;
  user: UserRecord;
  config: Config;
  store: Store;
  library: Library;
  search: SearchIndex;
  live: LiveHub;
  metadata: PhotoMetadata;
  people: People;
  /** The shared face recognition worker; the same one for everybody. */
  detector: FaceDetector;
  /** Visits to this person's share and file-request links. */
  stats: StatsStore;
}

declare module 'fastify' {
  interface FastifyRequest {
    tenant?: Tenant;
  }
}

const scope = new AsyncLocalStorage<Tenant>();

/** Runs `fn` (and everything it awaits) as this person. */
export const runAs = <R>(tenant: Tenant, fn: () => R): R => scope.run(tenant, fn);

/** Whose request is this? Throws rather than guessing, so data can never be read for the wrong person. */
export function currentTenant(): Tenant {
  const t = scope.getStore();
  if (!t) throw new Error('No signed-in person for this request');
  return t;
}

/**
 * An object that always forwards to the current person's copy of something (their store, library, config...).
 * It lets the file and link code stay the same while every request only ever sees its own person's data.
 */
export function scoped<T extends object>(pick: (t: Tenant) => T): T {
  return new Proxy({} as T, {
    get(_, prop) {
      const target = pick(currentTenant());
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
    set(_, prop, value) {
      return Reflect.set(pick(currentTenant()), prop, value);
    },
  });
}

export const INVITE_DAYS = 7;

export class Tenants {
  readonly metadata = new PhotoMetadata();
  readonly detector = new FaceDetector();
  readonly owner: Tenant;
  private members = new Map<string, Tenant>();

  constructor(private base: Config) {
    const ownerStore = new Store(base.dbPath);
    this.owner = this.build({ id: 'owner', name: 'You', role: 'admin', createdAt: 0 }, base, ownerStore);
    for (const user of ownerStore.data.users) this.members.set(user.id, this.open(user));
  }

  private dirFor(id: string) {
    return path.join(this.base.dataDir, 'users', id);
  }

  private configFor(id: string): Config {
    const dir = this.dirFor(id);
    return {
      ...this.base,
      filesDir: path.join(dir, 'files'),
      trashDir: path.join(dir, 'trash'),
      versionsDir: path.join(dir, 'versions'),
      incomingDir: path.join(dir, 'incoming'),
      dbPath: path.join(dir, 'db.json'),
    };
  }

  private build(user: UserRecord, config: Config, store: Store): Tenant {
    for (const dir of [config.filesDir, config.trashDir, config.versionsDir, config.incomingDir]) fs.mkdirSync(dir, { recursive: true });
    const search: SearchIndex = new SearchIndex(config, () => people.labels(), this.metadata);
    const people: People = new People(config, this.detector, () => search.markDirty());
    return {
      id: user.id,
      user,
      config,
      store,
      library: new Library(config, store),
      search,
      metadata: this.metadata,
      people,
      detector: this.detector,
      live: new LiveHub(config.filesDir, () => { search.markDirty(); people.schedule(); }),
      stats: new StatsStore(path.dirname(config.dbPath)),
    };
  }

  private open(user: UserRecord): Tenant {
    const config = this.configFor(user.id);
    return this.build(user, config, new Store(config.dbPath));
  }

  /** The owner first, then everyone else in the order they were added. */
  all(): Tenant[] {
    return [this.owner, ...this.members.values()];
  }

  /** People who can currently sign in or have working links. */
  active(): Tenant[] {
    return this.all().filter((t) => !t.user.disabled);
  }

  byId(id: string): Tenant | undefined {
    return id === this.owner.id ? this.owner : this.members.get(id);
  }

  /** New people start with a copy of the guide in their home folder; it is theirs to keep or delete. */
  private async welcome(tenant: Tenant) {
    try {
      await fs.promises.copyFile(path.join(this.base.assetsDir, 'walkthrough.html'), path.join(tenant.config.filesDir, 'Files walkthrough.html'), fs.constants.COPYFILE_EXCL);
    } catch {
      // A missing guide must never stop someone being added.
    }
  }

  async create(name: string): Promise<Tenant> {
    const user: UserRecord = { id: crypto.randomBytes(6).toString('hex'), name, role: 'member', createdAt: Date.now() };
    const tenant = this.open(user);
    this.members.set(user.id, tenant);
    await this.welcome(tenant);
    this.owner.store.data.users.push(user);
    await this.owner.store.save();
    return tenant;
  }

  async remove(id: string) {
    const tenant = this.members.get(id);
    if (!tenant) return;
    this.members.delete(id);
    tenant.live.close();
    await tenant.people.close();
    await tenant.stats.close();
    this.owner.store.data.users = this.owner.store.data.users.filter((u) => u.id !== id);
    await this.owner.store.save();
    await fs.promises.rm(this.dirFor(id), { recursive: true, force: true });
  }

  forSession(hash: string, now = Date.now()): Tenant | null {
    return this.active().find((t) => t.store.data.sessions.some((s) => s.hash === hash && s.expiresAt > now)) ?? null;
  }

  /** Share and upload links carry a random token; whoever's data holds it owns the link. */
  forToken(token: string): Tenant | null {
    return this.active().find((t) => t.store.data.shares.some((s) => s.token === token) || t.store.data.passes.some((p) => p.token === token)) ?? null;
  }

  forPasskey(credentialId: string): { tenant: Tenant; record: PasskeyRecord } | null {
    for (const tenant of this.active()) {
      const record = tenant.store.data.passkeys.find((p) => p.id === credentialId);
      if (record) return { tenant, record };
    }
    return null;
  }

  forInvite(token: string, now = Date.now()): Tenant | null {
    const hash = sha256(token);
    for (const tenant of this.members.values()) {
      const invite = tenant.user.invite;
      if (invite && invite.expiresAt > now && invite.hash === hash) return tenant;
    }
    return null;
  }

  /** Makes a fresh one-time sign-up link for someone, replacing any earlier one. */
  async invite(tenant: Tenant, replace: boolean): Promise<{ token: string; expiresAt: number }> {
    const token = crypto.randomBytes(24).toString('base64url');
    const expiresAt = Date.now() + INVITE_DAYS * 24 * 3600 * 1000;
    tenant.user.invite = { hash: sha256(token), expiresAt, replace };
    await this.owner.store.save();
    return { token, expiresAt };
  }
}
