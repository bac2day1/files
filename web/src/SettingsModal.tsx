import { startRegistration } from '@simplewebauthn/browser';
import { useCallback, useEffect, useState } from 'react';
import { api, formatAgo } from './api';
import { Modal } from './Modals';
import { I } from './Icons';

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

export function SettingsModal({ onClose }: { onClose: () => void }) {
  const [days, setDays] = useState<number | null>(null);
  const [keys, setKeys] = useState<Passkey[]>([]);
  const [name, setName] = useState('');
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const supported = typeof window !== 'undefined' && !!window.PublicKeyCredential;

  const load = useCallback(async () => {
    try {
      const [s, k] = await Promise.all([api<{ trashDays: number }>('GET', '/api/settings'), api<{ passkeys: Passkey[] }>('GET', '/api/passkeys')]);
      setDays(s.trashDays);
      setKeys(k.passkeys);
    } catch (err) {
      setError((err as Error).message);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const saveDays = async (d: number) => {
    setDays(d);
    try {
      await api('PUT', '/api/settings', { trashDays: d });
      setMsg('Saved');
    } catch (err) {
      setError((err as Error).message);
    }
  };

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
    <Modal title="Settings" onClose={onClose} wide>
      <h3 className="sub">Trash</h3>
      <p className="muted">How long deleted items wait before they are removed for good.</p>
      <div className="seg" role="group" aria-label="Keep deleted items for">
        {KEEP.map((k) => (
          <button key={k.days} className={days === k.days ? 'on' : ''} onClick={() => void saveDays(k.days)}>
            {k.label}
          </button>
        ))}
      </div>
      {days !== null && !KEEP.some((k) => k.days === days) && <p className="tiny muted">Currently {days} days.</p>}

      <h3 className="sub">Passkeys</h3>
      <p className="muted">Sign in with your fingerprint, face or device PIN instead of a code. Your authenticator app still works as the backup.</p>
      {keys.map((k) => (
        <div className="item" key={k.id}>
          <I.key size={22} />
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
      {supported ? (
        <div className="passkey-add">
          <input value={name} maxLength={40} onChange={(e) => setName(e.target.value)} placeholder="Name it, e.g. “Work laptop”" aria-label="Passkey name" />
          <button className="primary" disabled={busy} onClick={() => void addKey()}>
            Add a passkey
          </button>
        </div>
      ) : (
        <p className="muted tiny">This browser can’t make passkeys.</p>
      )}
      {msg && <div className="ok-note">{msg}</div>}
      {error && <div className="error">{error}</div>}
      <div className="modal-actions">
        <button className="ghost" onClick={onClose}>
          Done
        </button>
      </div>
    </Modal>
  );
}
