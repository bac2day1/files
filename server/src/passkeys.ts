import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticatorTransport,
} from '@simplewebauthn/server';
import type { Auth } from './auth.js';
import type { Config } from './config.js';
import { HttpError } from './paths.js';
import { currentTenant, type Tenant, type Tenants } from './tenants.js';

const CHALLENGE_TTL = 5 * 60 * 1000;

type Purpose = 'register' | 'login' | 'invite';

const userIdFor = (t: Tenant) => new TextEncoder().encode(t.id === 'owner' ? 'tag-files-owner' : `tag-files-user-${t.id}`);
const cleanPasskeyName = (v: unknown) => (typeof v === 'string' ? v.replace(/[\x00-\x1f]/g, '').trim().slice(0, 40) : '');

/** Passkeys (Face ID, Touch ID, Windows Hello, security keys) as the main way to sign in. The owner also keeps an authenticator-app code as a fallback. */
export function registerPasskeys(app: FastifyInstance, deps: { config: Config; tenants: Tenants; auth: Auth }) {
  const { config, tenants, auth } = deps;
  const rpID = new URL(config.adminOrigin).hostname;
  const challenges = new Map<string, { challenge: string; expiresAt: number; purpose: Purpose; tenantId?: string }>();

  const remember = (purpose: Purpose, challenge: string, tenantId?: string) => {
    const now = Date.now();
    for (const [k, v] of challenges) if (v.expiresAt <= now) challenges.delete(k);
    if (challenges.size > 100) throw new HttpError(429, 'Too many sign-in attempts. Try again shortly.');
    const id = crypto.randomBytes(16).toString('base64url');
    challenges.set(id, { challenge, expiresAt: now + CHALLENGE_TTL, purpose, tenantId });
    return id;
  };

  const take = (id: unknown, purpose: Purpose) => {
    const c = typeof id === 'string' ? challenges.get(id) : undefined;
    if (typeof id === 'string') challenges.delete(id);
    if (!c || c.purpose !== purpose || c.expiresAt <= Date.now()) throw new HttpError(400, 'That took too long. Please try again.');
    return c;
  };

  const needLogin = { onRequest: auth.requireLogin, preValidation: auth.rejoin };
  const transportsOf = (p: { transports?: string[] }) => p.transports as AuthenticatorTransport[] | undefined;

  const registrationOptions = (t: Tenant, replace = false) =>
    generateRegistrationOptions({
      rpName: 'Files',
      rpID,
      userName: t.id === 'owner' ? 'owner' : t.user.name,
      userID: userIdFor(t),
      attestationType: 'none',
      excludeCredentials: replace ? [] : t.store.data.passkeys.map((p) => ({ id: p.id, transports: transportsOf(p) })),
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
    });

  /** Checks the new passkey. With `replace`, everything older (passkeys and sign-ins) is dropped only after that check passes. */
  async function addPasskey(t: Tenant, expectedChallenge: string, response: never, name: unknown, replace = false) {
    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response,
        expectedChallenge,
        expectedOrigin: config.adminOrigin,
        expectedRPID: rpID,
        requireUserVerification: true,
      });
    } catch {
      throw new HttpError(400, 'That passkey could not be verified.');
    }
    if (!verification.verified) throw new HttpError(400, 'That passkey could not be verified.');
    const { credential } = verification.registrationInfo;
    const dup = tenants.forPasskey(credential.id);
    if (dup && !(replace && dup.tenant.id === t.id)) throw new HttpError(409, 'That passkey is already registered.');
    if (replace) {
      t.store.data.passkeys = [];
      t.store.data.sessions = [];
    }
    t.store.data.passkeys.push({
      id: credential.id,
      publicKey: Buffer.from(credential.publicKey).toString('base64url'),
      counter: credential.counter,
      transports: credential.transports,
      name: cleanPasskeyName(name) || 'Passkey',
      createdAt: Date.now(),
      lastUsedAt: null,
    });
  }

  app.get('/api/passkeys', needLogin, async (req) => ({
    passkeys: currentTenant().store.data.passkeys.map((p) => ({ id: p.id, name: p.name, createdAt: p.createdAt, lastUsedAt: p.lastUsedAt })),
    codes: auth.codeStatus(req),
  }));

  app.delete<{ Params: { id: string } }>('/api/passkeys/:id', needLogin, async (req) => {
    const me = currentTenant();
    const mine = me.store.data.passkeys;
    if (me.id !== 'owner' && mine.length <= 1 && mine.some((p) => p.id === req.params.id)) {
      throw new HttpError(409, 'This is your only passkey. Add another first, or ask the owner for a new invite.');
    }
    me.store.data.passkeys = mine.filter((p) => p.id !== req.params.id);
    if (me.id === 'owner') auth.passkeysChanged();
    me.store.log('passkey-removed', '');
    await me.store.save();
    return { ok: true };
  });

  app.post('/api/passkeys/register/options', needLogin, async () => {
    const me = currentTenant();
    const options = await registrationOptions(me);
    return { options, cid: remember('register', options.challenge, me.id) };
  });

  app.post<{ Body: { cid?: string; response?: never; name?: string } }>('/api/passkeys/register/verify', needLogin, async (req) => {
    const me = currentTenant();
    const c = take(req.body?.cid, 'register');
    if (c.tenantId !== me.id) throw new HttpError(400, 'That took too long. Please try again.');
    await addPasskey(me, c.challenge, req.body.response!, req.body.name);
    me.store.log('passkey-added', '');
    await me.store.save();
    return { ok: true };
  });

  // Public: signing in with a passkey. Wrong attempts count against the same limits as the code form.
  app.post('/api/passkeys/login/options', async (req) => {
    auth.checkThrottle(req);
    const all = tenants.active().flatMap((t) => t.store.data.passkeys);
    if (all.length === 0) throw new HttpError(409, 'No passkeys are set up');
    const options = await generateAuthenticationOptions({
      rpID,
      userVerification: 'required',
      allowCredentials: all.map((p) => ({ id: p.id, transports: transportsOf(p) })),
    });
    return { options, cid: remember('login', options.challenge) };
  });

  app.post<{ Body: { cid?: string; response?: { id?: string } } }>('/api/passkeys/login/verify', async (req, reply) => {
    auth.checkThrottle(req);
    const { challenge: expectedChallenge } = take(req.body?.cid, 'login');
    const found = tenants.forPasskey(String(req.body?.response?.id ?? ''));
    if (!found) {
      auth.recordFailure(req);
      throw new HttpError(401, 'That passkey is not recognised.');
    }
    const { tenant, record } = found;
    let verification;
    try {
      verification = await verifyAuthenticationResponse({
        response: req.body.response as never,
        expectedChallenge,
        expectedOrigin: config.adminOrigin,
        expectedRPID: rpID,
        requireUserVerification: true,
        credential: {
          id: record.id,
          publicKey: new Uint8Array(Buffer.from(record.publicKey, 'base64url')),
          counter: record.counter,
          transports: transportsOf(record),
        },
      });
    } catch {
      auth.recordFailure(req);
      throw new HttpError(401, 'That passkey did not work.');
    }
    if (!verification.verified) {
      auth.recordFailure(req);
      throw new HttpError(401, 'That passkey did not work.');
    }
    record.counter = verification.authenticationInfo.newCounter;
    record.lastUsedAt = Date.now();
    auth.recordSuccess(req);
    if (tenant.id === 'owner') auth.passkeyUnlock();
    tenant.store.log('passkey-login', '');
    await auth.startSession(reply, tenant);
    return { ok: true };
  });

  // ---- Sign-up links ----

  const inviteTenant = (token: unknown) => {
    const t = typeof token === 'string' ? tenants.forInvite(token) : null;
    if (!t) throw new HttpError(404, 'This invite link is not valid any more. Ask for a new one.');
    return t;
  };

  app.get<{ Params: { token: string } }>('/api/invite/:token', async (req) => {
    auth.checkThrottle(req);
    try {
      return { name: inviteTenant(req.params.token).user.name };
    } catch (err) {
      auth.recordFailure(req);
      throw err;
    }
  });

  app.post<{ Body: { token?: string } }>('/api/invite/options', async (req) => {
    auth.checkThrottle(req);
    const t = inviteTenant(req.body?.token);
    const options = await registrationOptions(t, t.user.invite?.replace === true);
    return { options, cid: remember('invite', options.challenge, t.id) };
  });

  app.post<{ Body: { token?: string; cid?: string; response?: never; name?: string } }>('/api/invite/verify', async (req, reply) => {
    auth.checkThrottle(req);
    const t = inviteTenant(req.body?.token);
    const c = take(req.body?.cid, 'invite');
    if (c.tenantId !== t.id) throw new HttpError(400, 'That took too long. Please try again.');
    await addPasskey(t, c.challenge, req.body.response!, req.body.name, t.user.invite?.replace === true);
    delete t.user.invite;
    t.store.log('passkey-added', '', 'from an invite');
    await Promise.all([t.store.save(), tenants.owner.store.save()]);
    await auth.startSession(reply, t);
    return { ok: true };
  });
}
