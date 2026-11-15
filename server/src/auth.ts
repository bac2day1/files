import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import QRCode from 'qrcode';
import type { Config } from './config.js';
import { CodeGuard, describeWait, freshLock, type CodeStatus, type WrongResult } from './codeGuard.js';
import type { CodeLock } from './db.js';
import { HttpError } from './paths.js';
import { Tenants, runAs, sha256, type Tenant } from './tenants.js';
import { generateSecret, otpauthUri, verifyTotp } from './totp.js';

const COOKIE = 'sid';
const BACKUP_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function safeEqual(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function generateBackupCode(): string {
  const bytes = crypto.randomBytes(8);
  let raw = '';
  for (const b of bytes) raw += BACKUP_ALPHABET[b % BACKUP_ALPHABET.length];
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

/** Counts failures per key inside a rolling window. */
export class FailureLimiter {
  private hits = new Map<string, { count: number; resetAt: number }>();
  constructor(
    private max: number,
    private windowMs: number,
  ) {}

  blocked(key: string, now = Date.now()): boolean {
    const hit = this.hits.get(key);
    if (!hit || hit.resetAt <= now) return false;
    return hit.count >= this.max;
  }

  fail(key: string, now = Date.now()) {
    const hit = this.hits.get(key);
    if (!hit || hit.resetAt <= now) this.hits.set(key, { count: 1, resetAt: now + this.windowMs });
    else hit.count++;
    if (this.hits.size > 5000) for (const [k, v] of this.hits) if (v.resetAt <= now) this.hits.delete(k);
  }

  reset(key: string) {
    this.hits.delete(key);
  }
}

export function clientIp(req: FastifyRequest): string {
  const cf = req.headers['cf-connecting-ip'];
  return (typeof cf === 'string' ? cf : req.ip) || 'unknown';
}

export class Auth {
  private perIp = new FailureLimiter(5, 15 * 60 * 1000);
  private global = new FailureLimiter(30, 15 * 60 * 1000);
  private setupKey: string | null = null;
  private pending: { secret: string; expiresAt: number } | null = null;
  private guard: CodeGuard;

  constructor(
    private tenants: Tenants,
    private config: Config,
    private log: (msg: string) => void,
  ) {
    this.guard = new CodeGuard(
      () => this.codeLock(),
      () => this.store.data.passkeys.length > 0,
    );
    if (!this.store.data.auth) {
      this.setupKey = crypto.randomBytes(18).toString('base64url');
      this.log(`FIRST-TIME SETUP: open ${config.adminOrigin}/ and enter this setup key: ${this.setupKey}`);
    } else if (config.unlockCodes) {
      this.guard.clear();
      void this.store.save();
      this.log('UNLOCK_CODES is set: authenticator-code sign-in has been re-opened. Remove the setting once you are in.');
    }
  }

  /** Code sign-in (authenticator app and backup codes) belongs to the owner alone; everyone else uses passkeys. */
  private get store() {
    return this.tenants.owner.store;
  }

  private codeLock(): CodeLock {
    const auth = this.store.data.auth;
    if (!auth) return freshLock();
    return (auth.codeLock ??= freshLock());
  }

  /** Where authenticator-code sign-in stands for this visitor. */
  codeStatus(req: FastifyRequest): CodeStatus {
    return this.guard.status(clientIp(req));
  }

  /** A passkey sign-in re-opens code sign-in. */
  passkeyUnlock() {
    if (this.guard.passkey()) this.store.log('codes-on', '');
  }

  /** Removing the last passkey must never leave codes switched off with no way back. */
  passkeysChanged() {
    if (this.store.data.passkeys.length === 0 && this.codeLock().off) this.guard.clear();
  }

  private blockedMessage(status: CodeStatus): string {
    const hint = this.store.data.passkeys.length > 0 ? ' Your passkey still works.' : '';
    if (status.mode === 'off') return 'Code sign-in is switched off after too many wrong codes. Sign in with your passkey to turn it back on.';
    if (status.mode === 'paused') return `Too many wrong codes. Code sign-in is paused for ${describeWait(status.until - Date.now())}.${hint}`;
    return '';
  }

  private wrongMessage(r: WrongResult): string {
    if (r.status.mode !== 'open') return `That code did not work. ${this.blockedMessage(r.status)}`;
    const tries = (n: number) => `${n} more wrong code${n === 1 ? '' : 's'}`;
    if (r.offIn !== null) return `That code did not work. After ${tries(r.offIn)}, code sign-in switches off until you use a passkey.`;
    if (r.triesLeft !== null && r.triesLeft <= 1) return `That code did not work. After ${tries(r.triesLeft)}, sign-in pauses for a while.`;
    return 'That code did not work.';
  }

  get enrolled(): boolean {
    return this.store.data.auth !== null;
  }

  checkThrottle(req: FastifyRequest) {
    if (this.perIp.blocked(clientIp(req)) || this.global.blocked('*')) {
      throw new HttpError(429, 'Too many attempts. Wait 15 minutes and try again.');
    }
  }

  recordFailure(req: FastifyRequest) {
    this.perIp.fail(clientIp(req));
    this.global.fail('*');
  }

  recordSuccess(req: FastifyRequest) {
    this.perIp.reset(clientIp(req));
  }

  /** Who is signed in on this request, if anyone. */
  tenantFor(req: FastifyRequest): Tenant | null {
    const sid = req.cookies[COOKIE];
    if (!sid) return null;
    return this.tenants.forSession(sha256(sid));
  }

  isLoggedIn(req: FastifyRequest): boolean {
    return this.tenantFor(req) !== null;
  }

  async startSession(reply: FastifyReply, tenant: Tenant = this.tenants.owner) {
    const sid = crypto.randomBytes(32).toString('base64url');
    const now = Date.now();
    const store = tenant.store;
    const sessions = store.data.sessions.filter((s) => s.expiresAt > now);
    sessions.push({ hash: sha256(sid), expiresAt: now + this.config.sessionTtlMs });
    store.data.sessions = sessions.slice(-20);
    await store.save();
    reply.setCookie(COOKIE, sid, {
      httpOnly: true,
      sameSite: 'strict',
      secure: this.config.cookieSecure,
      path: '/',
      maxAge: Math.floor(this.config.sessionTtlMs / 1000),
    });
  }

  /** Pins the request to the signed-in person for everything that runs after it. */
  requireLogin = (req: FastifyRequest, _reply: FastifyReply, done: (err?: Error) => void) => {
    const tenant = this.tenantFor(req);
    if (!tenant) return done(new HttpError(401, 'Please sign in'));
    req.tenant = tenant;
    runAs(tenant, done);
  };

  /** Reading the body can drop the per-request context, so pin it again before the handler runs. */
  rejoin = (req: FastifyRequest, _reply: FastifyReply, done: (err?: Error) => void) => {
    if (!req.tenant) return done(new HttpError(401, 'Please sign in'));
    runAs(req.tenant, done);
  };

  register(app: FastifyInstance) {
    app.get('/api/session', async (req) => {
      const me = this.tenantFor(req);
      return {
        state: !this.enrolled ? 'needs-setup' : me ? 'logged-in' : 'logged-out',
        passkeys: this.tenants.active().some((t) => t.store.data.passkeys.length > 0),
        codes: this.codeStatus(req),
        ...(me ? { user: { id: me.id, name: me.user.name, role: me.user.role } } : {}),
      };
    });

    app.post<{ Body: { setupKey?: string } }>('/api/setup/begin', async (req) => {
      if (this.enrolled || !this.setupKey) throw new HttpError(409, 'Already set up');
      this.checkThrottle(req);
      if (typeof req.body?.setupKey !== 'string' || !safeEqual(req.body.setupKey.trim(), this.setupKey)) {
        this.recordFailure(req);
        throw new HttpError(403, 'That setup key is not right. Check the container logs.');
      }
      const secret = generateSecret();
      this.pending = { secret, expiresAt: Date.now() + 15 * 60 * 1000 };
      const uri = otpauthUri(secret, 'admin', this.config.adminHost);
      return { secret, uri, qr: await QRCode.toString(uri, { type: 'svg', margin: 1, width: 220 }) };
    });

    app.post<{ Body: { setupKey?: string; code?: string } }>('/api/setup/confirm', async (req, reply) => {
      if (this.enrolled || !this.setupKey) throw new HttpError(409, 'Already set up');
      this.checkThrottle(req);
      const { setupKey, code } = req.body ?? {};
      if (typeof setupKey !== 'string' || !safeEqual(setupKey.trim(), this.setupKey) || !this.pending || this.pending.expiresAt < Date.now()) {
        this.recordFailure(req);
        throw new HttpError(403, 'Setup expired. Start again.');
      }
      const step = typeof code === 'string' ? verifyTotp(this.pending.secret, code.replace(/\s/g, ''), 0) : null;
      if (step === null) {
        this.recordFailure(req);
        throw new HttpError(400, 'That code did not match. Wait for a fresh one and try again.');
      }
      const backupCodes = Array.from({ length: 10 }, generateBackupCode);
      this.store.data.auth = {
        secret: this.pending.secret,
        backupHashes: backupCodes.map((c) => sha256(c)),
        lastStep: step,
      };
      this.pending = null;
      this.setupKey = null;
      await this.startSession(reply);
      return { backupCodes };
    });

    app.post<{ Body: { code?: string } }>('/api/login', async (req, reply) => {
      const auth = this.store.data.auth;
      if (!auth) throw new HttpError(409, 'Setup is not finished');
      const status = this.codeStatus(req);
      if (status.mode !== 'open') throw new HttpError(429, this.blockedMessage(status));
      const ip = clientIp(req);
      const input = typeof req.body?.code === 'string' ? req.body.code.replace(/[\s]/g, '') : '';
      const step = verifyTotp(auth.secret, input, auth.lastStep);
      let ok = false;
      let usedBackup = false;
      if (step !== null) {
        auth.lastStep = step;
        ok = true;
      } else {
        const hash = sha256(input.toUpperCase());
        const idx = auth.backupHashes.indexOf(hash);
        if (idx >= 0) {
          auth.backupHashes.splice(idx, 1);
          ok = true;
          usedBackup = true;
        }
      }
      if (!ok) {
        const result = this.guard.wrong(ip);
        if (result.switchedOff) this.store.log('codes-off', '');
        await this.store.save();
        throw new HttpError(401, this.wrongMessage(result));
      }
      this.guard.right(ip);
      await this.startSession(reply);
      return { ok: true, backupCodesLeft: auth.backupHashes.length, usedBackup };
    });

    app.post('/api/logout', async (req, reply) => {
      const sid = req.cookies[COOKIE];
      if (sid) {
        const hash = sha256(sid);
        const mine = this.tenants.forSession(hash);
        if (mine) {
          mine.store.data.sessions = mine.store.data.sessions.filter((s) => s.hash !== hash);
          await mine.store.save();
        }
      }
      reply.clearCookie(COOKIE, { path: '/' });
      return { ok: true };
    });
  }
}
