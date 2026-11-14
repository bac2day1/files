import { startRegistration } from '@simplewebauthn/browser';
import { useCallback, useEffect, useState } from 'react';
import { ActivityView } from './ActivityView';
import { api, formatAgo } from './api';
import { I } from './Icons';
import { LinksView } from './LinksView';

export type SettingsTab = 'links' | 'activity' | 'security' | 'general';

interface Passkey {
  id: string;
  name: string;
  createdAt: number;
  lastUsedAt: number | null;
}

const KEEP = [
  { label: '7 days', days: 7 },
  { label: '30 days', days: 30 },
  { label: '90 days', days: 90 },
  { label: 'Until I empty it', days: 0 },
];

function Security() {
  const [keys, setKeys] = useState<Passkey[]>([]);
  const [name, setName] = useState('');
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const supported = typeof window !== 'undefined' && !!window.PublicKeyCredential;

  const load = useCallback(async () => {
    try {
      setKeys((await api<{ passkeys: Passkey[] }>('GET', '/api/passkeys')).passkeys);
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
      <p className="muted lead">Sign in with your fingerprint, face or device PIN instead of a code. Your authenticator app still works as the backup, so adding a passkey never locks you out.</p>
      <div className="panel list">
        {keys.length === 0 && <div className="empty muted">No passkeys yet.</div>}
        {keys.map((k) => (
          <div className="item" key={k.id}>
            <I.key size={26} />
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
      {msg && <div className="ok-note">{msg}</div>}
      {error && <div className="error">{error}</div>}
    </>
  );
}

function General() {
  const [days, setDays] = useState<number | null>(null);
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    api<{ trashDays: number }>('GET', '/api/settings').then(
      (s) => setDays(s.trashDays),
      (err: Error) => setError(err.message),
    );
  }, []);

  const saveDays = async (d: number) => {
    setDays(d);
    try {
      await api('PUT', '/api/settings', { trashDays: d });
      setMsg('Saved');
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <>
      <h2 className="section">Trash</h2>
      <p className="muted lead">How long deleted items wait before they are removed for good.</p>
      <div className="seg" role="group" aria-label="Keep deleted items for">
        {KEEP.map((k) => (
          <button key={k.days} className={days === k.days ? 'on' : ''} onClick={() => void saveDays(k.days)}>
            {k.label}
          </button>
        ))}
      </div>
      {days !== null && !KEEP.some((k) => k.days === days) && <p className="tiny muted">Currently {days} days.</p>}
      {msg && <div className="ok-note">{msg}</div>}
      {error && <div className="error">{error}</div>}
    </>
  );
}

const TABS: { id: SettingsTab; label: string; icon: keyof typeof I }[] = [
  { id: 'links', label: 'Shared links', icon: 'link' },
  { id: 'activity', label: 'Activity', icon: 'activity' },
  { id: 'security', label: 'Security', icon: 'shield' },
  { id: 'general', label: 'General', icon: 'gear' },
];

export function SettingsView({
  tab,
  onTab,
  waiting,
  onExpired,
  onChanged,
  notify,
}: {
  tab: SettingsTab;
  onTab: (t: SettingsTab) => void;
  waiting: number;
  onExpired: () => void;
  onChanged: () => void;
  notify: (text: string, tone?: 'ok' | 'error') => void;
}) {
  return (
    <>
      <h1 className="page-title">Settings</h1>
      <div className="subtabs" role="tablist" aria-label="Settings sections">
        {TABS.map((t) => {
          const Icon = I[t.icon];
          return (
            <button key={t.id} role="tab" aria-selected={tab === t.id} className={tab === t.id ? 'on' : ''} onClick={() => onTab(t.id)}>
              <Icon size={20} /> {t.label}
              {t.id === 'activity' && waiting > 0 && (
                <span className="pip" aria-label={`${waiting} waiting for approval`}>
                  {waiting}
                </span>
              )}
            </button>
          );
        })}
      </div>
      <div role="tabpanel">
        {tab === 'links' && <LinksView onExpired={onExpired} />}
        {tab === 'activity' && <ActivityView onExpired={onExpired} onChanged={onChanged} notify={notify} />}
        {tab === 'security' && <Security />}
        {tab === 'general' && <General />}
      </div>
    </>
  );
}
