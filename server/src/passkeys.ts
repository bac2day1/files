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
import type { Store } from './db.js';
import { HttpError } from './paths.js';

const CHALLENGE_TTL = 5 * 60 * 1000;
const USER_ID = new TextEncoder().encode('tag-files-owner');

/** Passkeys (Face ID, Touch ID, Windows Hello, security keys) as a faster way to sign in. The authenticator-app code always still works. */
export function registerPasskeys(app: FastifyInstance, deps: { config: Config; store: Store; auth: Auth }) {
  const { config, store, auth } = deps;
  const rpID = new URL(config.adminOrigin).hostname;
  const challenges = new Map<string, { challenge: string; expiresAt: number; purpose: 'register' | 'login' }>();

  const remember = (purpose: 'register' | 'login', challenge: string) => {
    const now = Date.now();
    for (const [k, v] of challenges) if (v.expiresAt <= now) challenges.delete(k);
    if (challenges.size > 100) throw new HttpError(429, 'Too many sign-in attempts. Try again shortly.');
    const id = crypto.randomBytes(16).toString('base64url');
    challenges.set(id, { challenge, expiresAt: now + CHALLENGE_TTL, purpose });
    return id;
  };

  const take = (id: unknown, purpose: 'register' | 'login') => {
    const c = typeof id === 'string' ? challenges.get(id) : undefined;
    if (typeof id === 'string') challenges.delete(id);
    if (!c || c.purpose !== purpose || c.expiresAt <= Date.now()) throw new HttpError(400, 'That took too long. Please try again.');
    return c.challenge;
  };

  const needLogin = { onRequest: auth.requireLogin };

  app.get('/api/passkeys', needLogin, async (req) => ({
    passkeys: store.data.passkeys.map((p) => ({ id: p.id, name: p.name, createdAt: p.createdAt, lastUsedAt: p.lastUsedAt })),
    codes: auth.codeStatus(req),
  }));

  app.delete<{ Params: { id: string } }>('/api/passkeys/:id', needLogin, async (req) => {
    store.data.passkeys = store.data.passkeys.filter((p) => p.id !== req.params.id);
    auth.passkeysChanged();
    store.log('passkey-removed', '');
    await store.save();
    return { ok: true };
  });

  app.post('/api/passkeys/register/options', needLogin, async () => {
    const options = await generateRegistrationOptions({
      rpName: 'Files',
      rpID,
      userName: 'owner',
      userID: USER_ID,
      attestationType: 'none',
      excludeCredentials: store.data.passkeys.map((p) => ({ id: p.id, transports: p.transports as AuthenticatorTransport[] | undefined })),
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
    });
    return { options, cid: remember('register', options.challenge) };
  });

  app.post<{ Body: { cid?: string; response?: never; name?: string } }>('/api/passkeys/register/verify', needLogin, async (req) => {
    const expectedChallenge = take(req.body?.cid, 'register');
    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response: req.body.response!,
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
    const name = typeof req.body.name === 'string' ? req.body.name.replace(/[\x00-\x1f]/g, '').trim().slice(0, 40) : '';
    store.data.passkeys.push({
      id: credential.id,
      publicKey: Buffer.from(credential.publicKey).toString('base64url'),
      counter: credential.counter,
      transports: credential.transports,
      name: name || 'Passkey',
      createdAt: Date.now(),
      lastUsedAt: null,
    });
    store.log('passkey-added', '');
    await store.save();
    return { ok: true };
  });

  // Public: signing in with a passkey. Wrong attempts count against the same limits as the code form.
  app.post('/api/passkeys/login/options', async (req) => {
    auth.checkThrottle(req);
    if (store.data.passkeys.length === 0) throw new HttpError(409, 'No passkeys are set up');
    const options = await generateAuthenticationOptions({
      rpID,
      userVerification: 'required',
      allowCredentials: store.data.passkeys.map((p) => ({ id: p.id, transports: p.transports as AuthenticatorTransport[] | undefined })),
    });
    return { options, cid: remember('login', options.challenge) };
  });

  app.post<{ Body: { cid?: string; response?: { id?: string } } }>('/api/passkeys/login/verify', async (req, reply) => {
    auth.checkThrottle(req);
    const expectedChallenge = take(req.body?.cid, 'login');
    const record = store.data.passkeys.find((p) => p.id === req.body?.response?.id);
    if (!record) {
      auth.recordFailure(req);
      throw new HttpError(401, 'That passkey is not recognised.');
    }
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
          transports: record.transports as AuthenticatorTransport[] | undefined,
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
    auth.passkeyUnlock();
    store.log('passkey-login', '');
    await auth.startSession(reply);
    return { ok: true };
  });
}
