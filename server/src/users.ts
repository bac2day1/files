import type { FastifyInstance } from 'fastify';
import type { Auth } from './auth.js';
import type { Config } from './config.js';
import { HttpError, dirSize } from './paths.js';
import type { Tenant, Tenants } from './tenants.js';

const MAX_USERS = 25;

function cleanName(value: unknown): string {
  return typeof value === 'string' ? value.replace(/[\x00-\x1f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40) : '';
}

/**
 * Owner-only people management. It only ever reports who exists, how much space they use and whether they can sign in.
 * Nothing here can list, open or download anyone else's files, links or history.
 */
export function registerUsers(app: FastifyInstance, deps: { config: Config; tenants: Tenants; auth: Auth }) {
  const { config, tenants, auth } = deps;

  app.register(async (api) => {
    api.addHook('onRequest', auth.requireLogin);
    api.addHook('onRequest', async (req) => {
      if (req.tenant?.user.role !== 'admin') throw new HttpError(403, 'Only the owner can manage people');
    });

    const summary = async (t: Tenant) => ({
      id: t.id,
      name: t.user.name,
      owner: t.id === 'owner',
      createdAt: t.user.createdAt || null,
      disabled: t.user.disabled === true,
      passkeys: t.store.data.passkeys.length,
      lastSeen: t.store.data.passkeys.reduce<number | null>((m, p) => (p.lastUsedAt && (m === null || p.lastUsedAt > m) ? p.lastUsedAt : m), null),
      bytes: await dirSize(t.config.filesDir).catch(() => 0),
      invitePending: t.user.invite && t.user.invite.expiresAt > Date.now() ? t.user.invite.expiresAt : null,
    });

    const inviteUrl = (token: string) => `${config.adminOrigin}/?invite=${token}`;

    const member = (id: string) => {
      const t = tenants.byId(id);
      if (!t || t.id === 'owner') throw new HttpError(404, 'Person not found');
      return t;
    };

    api.get('/api/users', async () => ({ users: await Promise.all(tenants.all().map(summary)) }));

    api.post<{ Body: { name?: string } }>('/api/users', async (req) => {
      const name = cleanName(req.body?.name);
      if (!name) throw new HttpError(400, 'Type a name for them');
      const taken = tenants.all().some((t) => t.user.name.toLowerCase() === name.toLowerCase()) || name.toLowerCase() === 'you';
      if (taken) throw new HttpError(409, 'Someone already has that name');
      if (tenants.all().length >= MAX_USERS) throw new HttpError(400, 'That is the most people this can hold');
      const t = await tenants.create(name);
      const { token, expiresAt } = await tenants.invite(t, false);
      tenants.owner.store.log('user-added', name);
      await tenants.owner.store.save();
      return { user: await summary(t), inviteUrl: inviteUrl(token), expiresAt };
    });

    /** A fresh sign-up link. If they already have passkeys, finishing it replaces them (for a lost or stolen device). */
    api.post<{ Params: { id: string } }>('/api/users/:id/invite', async (req) => {
      const t = member(req.params.id);
      const { token, expiresAt } = await tenants.invite(t, t.store.data.passkeys.length > 0);
      tenants.owner.store.log('user-invited', t.user.name);
      await tenants.owner.store.save();
      return { inviteUrl: inviteUrl(token), expiresAt, replaces: t.store.data.passkeys.length > 0 };
    });

    /** Names and dates only: enough to tell which device is which, never the keys themselves. */
    api.get<{ Params: { id: string } }>('/api/users/:id/passkeys', async (req) => ({
      passkeys: member(req.params.id).store.data.passkeys.map((p) => ({ id: p.id, name: p.name, createdAt: p.createdAt, lastUsedAt: p.lastUsedAt })),
    }));

    /**
     * Removing a passkey can only lock someone out, never let anyone in: nothing can be added for them, and everyone
     * they are signed in as is signed out so a lost or stolen device stops working right away. They get back in with a re-invite.
     */
    api.delete<{ Params: { id: string; passkey: string } }>('/api/users/:id/passkeys/:passkey', async (req) => {
      const t = member(req.params.id);
      if (!t.store.data.passkeys.some((p) => p.id === req.params.passkey)) throw new HttpError(404, 'Passkey not found');
      t.store.data.passkeys = t.store.data.passkeys.filter((p) => p.id !== req.params.passkey);
      t.store.data.sessions = [];
      tenants.owner.store.log('user-passkey-removed', t.user.name);
      await Promise.all([tenants.owner.store.save(), t.store.save()]);
      return { ok: true, user: await summary(t) };
    });

    api.post<{ Params: { id: string }; Body: { disabled?: boolean } }>('/api/users/:id/disabled', async (req) => {
      const t = member(req.params.id);
      const disabled = req.body?.disabled === true;
      t.user.disabled = disabled ? true : undefined;
      if (disabled) t.store.data.sessions = [];
      tenants.owner.store.log(disabled ? 'user-disabled' : 'user-enabled', t.user.name);
      await Promise.all([tenants.owner.store.save(), t.store.save()]);
      return { ok: true, user: await summary(t) };
    });

    /** Removes the person and everything they stored. The caller must repeat their name so this can never happen by accident. */
    api.delete<{ Params: { id: string }; Querystring: { confirm?: string } }>('/api/users/:id', async (req) => {
      const t = member(req.params.id);
      if (cleanName(req.query.confirm).toLowerCase() !== t.user.name.toLowerCase()) throw new HttpError(400, 'Type their name to confirm');
      await tenants.remove(t.id);
      tenants.owner.store.log('user-removed', t.user.name);
      await tenants.owner.store.save();
      return { ok: true };
    });
  });
}
