import { startRegistration } from '@simplewebauthn/browser';
import { useCallback, useEffect, useState } from 'react';
import { ActivityView } from './ActivityView';
import { api, formatAgo } from './api';
import { I } from './Icons';
import { LinksView } from './LinksView';
import { PeopleView } from './PeopleView';
import type { SettingsTab } from './route';
import { UsersView } from './UsersView';

export type { SettingsTab };

interface Passkey {
  id: string;
  name: string;
  createdAt: number;
  lastUsedAt: number | null;
}

function Security({ admin }: { admin: boolean }) {
  const [keys, setKeys] = useState<Passkey[]>([]);
  const [codes, setCodes] = useState<{ mode: 'open' | 'paused' | 'off'; until: number }>({ mode: 'open', until: 0 });
  const [name, setName] = useState('');
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const supported = typeof window !== 'undefined' && !!window.PublicKeyCredential;

  const load = useCallback(async () => {
    try {
      const r = await api<{ passkeys: Passkey[]; codes?: { mode: 'open' | 'paused' | 'off'; until?: number } }>('GET', '/api/passkeys');
      setKeys(r.passkeys);
      setCodes({ mode: r.codes?.mode ?? 'open', until: r.codes?.until ?? 0 });
    } catch (err) {
      setError((err as Error).message);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const addKey = async () => {
    setBusy(true);
    setError('');
    setMsg('');
    try {
      const { cid, options } = await api<{ cid: string; options: Parameters<typeof startRegistration>[0]['optionsJSON'] }>('POST', '/api/passkeys/register/options');
      const response = await startRegistration({ optionsJSON: options });
      await api('POST', '/api/passkeys/register/verify', { cid, response, name: name.trim() || 'This device' });
      setName('');
      setMsg('Passkey added. You can now sign in with it.');
      await load();
    } catch (err) {
      const e = err as Error;
      setError(e.name === 'NotAllowedError' ? 'That was cancelled. Nothing was added.' : e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <h2 className="section">Passkeys</h2>
      <p className="muted lead">
        {admin
          ? 'Your passkey is the main way to sign in: fingerprint, face or device PIN. Your authenticator app stays as the backup.'
          : 'Your passkey is how you sign in: fingerprint, face or device PIN. Add one for each device you use. If you lose them all, the owner can send you a fresh sign-up link.'}
      </p>
      {admin && keys.length === 0 && (
        <div className="warn-note">Add a passkey to make it your main sign-in. Until you do, everyone signs in with the authenticator code.</div>
      )}
      <div className="panel list">
        {keys.length === 0 && <div className="empty muted">No passkeys yet.</div>}
        {keys.map((k) => (
          <div className="item" key={k.id}>
            <span className="tile" style={{ width: 44, height: 44, ['--tile' as string]: '#5aa2ff' }}>
              <I.key size={26} />
            </span>
            <span className="name">
              {k.name}
              <span className="muted tiny block">
                Added {formatAgo(k.createdAt)}
                {k.lastUsedAt ? ` · used ${formatAgo(k.lastUsedAt)}` : ' · not used yet'}
              </span>
            </span>
            <button
              className="btn ghost small"
              onClick={async () => {
                await api('DELETE', `/api/passkeys/${k.id}`).catch((e: Error) => setError(e.message));
                await load();
              }}
            >
              Remove
            </button>
          </div>
        ))}
      </div>
      {supported ? (
        <div className="passkey-add">
          <input value={name} maxLength={40} onChange={(e) => setName(e.target.value)} placeholder="Name it, e.g. “My iPhone”" aria-label="Passkey name" />
          <button className="primary" disabled={busy} onClick={() => void addKey()}>
            Add a passkey
          </button>
        </div>
      ) : (
        <p className="muted tiny">This browser can’t make passkeys.</p>
      )}
      <p className="muted tiny">
        Tip: open this page on your phone to add the phone itself. Add at least two (for example phone and laptop) so losing one device never matters.
      </p>
      {admin && (
        <>
      <h2 className="section">Backup: authenticator code</h2>
      <p className="muted lead">
        Wrong codes are met with growing pauses, from a minute up to an hour. After 10 wrong codes in a row, code sign-in switches off completely until you sign in with a passkey.
        {keys.length === 0 && ' (The full switch-off only applies once you have a passkey, so you can never lock yourself out.)'}
      </p>
      <div className={codes.mode === 'open' ? 'ok-note' : 'warn-note'}>
        {codes.mode === 'open' && 'Code sign-in is on.'}
        {codes.mode === 'paused' && `Code sign-in is paused until ${new Date(codes.until).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} after wrong codes.`}
        {codes.mode === 'off' && 'Code sign-in is switched off after too many wrong codes. Signing in with a passkey turns it back on.'}
      </div>
      </>
      )}
      {msg && <div className="ok-note">{msg}</div>}
      {error && <div className="error">{error}</div>}
    </>
  );
}

const TABS: { id: SettingsTab; label: string; icon: keyof typeof I; adminOnly?: boolean }[] = [
  { id: 'activity', label: 'Activity', icon: 'activity' },
  { id: 'links', label: 'Shared links', icon: 'link' },
  { id: 'people', label: 'Known people', icon: 'users' },
  { id: 'security', label: 'Security', icon: 'shield' },
  { id: 'users', label: 'Logins', icon: 'key', adminOnly: true },
];

export function SettingsView({
  tab,
  onTab,
  onExpired,
  notify,
  admin,
}: {
  tab: SettingsTab;
  onTab: (t: SettingsTab) => void;
  onExpired: () => void;
  notify: (text: string, tone?: 'ok' | 'error') => void;
  admin: boolean;
}) {
  const tabs = TABS.filter((t) => admin || !t.adminOnly);
  const current = tabs.some((t) => t.id === tab) ? tab : 'activity';
  return (
    <>
      <h1 className="page-title">Settings</h1>
      <div className="subtabs settings-tabs" role="tablist" aria-label="Settings sections">
        {tabs.map((t) => {
          const Icon = I[t.icon];
          return (
            <button key={t.id} role="tab" aria-selected={current === t.id} className={current === t.id ? 'on' : ''} onClick={() => onTab(t.id)}>
              <Icon size={20} /> {t.label}
            </button>
          );
        })}
      </div>
      <div role="tabpanel">
        {current === 'links' && <LinksView onExpired={onExpired} />}
        {current === 'activity' && <ActivityView onExpired={onExpired} notify={notify} />}
        {current === 'security' && <Security admin={admin} />}
        {current === 'people' && <PeopleView onError={(message) => notify(message, 'error')} />}
        {current === 'users' && <UsersView onExpired={onExpired} notify={notify} />}
      </div>
    </>
  );
}
