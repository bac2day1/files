import { useState, type FormEvent } from 'react';
import { api } from './api';

export function Login({ onDone }: { onDone: () => void }) {
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api('POST', '/api/login', { code });
      onDone();
    } catch (err) {
      setError((err as Error).message);
      setCode('');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="center">
      <form className="panel auth" onSubmit={submit}>
        <div className="logo big">📁</div>
        <h1>Files</h1>
        <p className="muted">Enter the 6-digit code from your authenticator app.</p>
        <input
          className="code"
          autoFocus
          autoComplete="one-time-code"
          inputMode="text"
          placeholder="123456"
          value={code}
          onChange={(e) => setCode(e.target.value)}
          aria-label="Authenticator code"
        />
        {error && <div className="error">{error}</div>}
        <button className="primary" disabled={busy || code.trim().length < 6}>
          {busy ? 'Checking…' : 'Sign in'}
        </button>
        <p className="tiny muted">Lost your phone? Type one of your backup codes instead.</p>
      </form>
    </div>
  );
}

interface Begin {
  secret: string;
  qr: string;
}

export function Setup({ onDone }: { onDone: () => void }) {
  const [key, setKey] = useState('');
  const [begin, setBegin] = useState<Begin | null>(null);
  const [code, setCode] = useState('');
  const [backup, setBackup] = useState<string[] | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (backup) {
    return (
      <div className="center">
        <div className="panel auth wide">
          <h1>Save your backup codes</h1>
          <p className="muted">
            If you lose your phone, each of these works once in place of the 6-digit code. They will not be shown again.
          </p>
          <div className="codes">
            {backup.map((c) => (
              <code key={c}>{c}</code>
            ))}
          </div>
          <button className="ghost" onClick={() => void navigator.clipboard.writeText(backup.join('\n'))}>
            Copy all
          </button>
          <button className="primary" onClick={onDone}>
            I saved them — continue
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="center">
      <div className="panel auth wide">
        <h1>First-time setup</h1>
        {!begin ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void run(async () => setBegin(await api<Begin>('POST', '/api/setup/begin', { setupKey: key })));
            }}
          >
            <p className="muted">
              Paste the setup key printed in the container logs (Portainer → this container → Logs). It proves you are the owner.
            </p>
            <input autoFocus value={key} onChange={(e) => setKey(e.target.value)} placeholder="Setup key" aria-label="Setup key" />
            {error && <div className="error">{error}</div>}
            <button className="primary" disabled={busy || !key.trim()}>
              Continue
            </button>
          </form>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void run(async () => setBackup((await api<{ backupCodes: string[] }>('POST', '/api/setup/confirm', { setupKey: key, code })).backupCodes));
            }}
          >
            <p className="muted">Scan this with Google Authenticator (or any authenticator app), then enter the code it shows.</p>
            <img className="qr" alt="Authenticator QR code" src={`data:image/svg+xml;utf8,${encodeURIComponent(begin.qr)}`} />
            <p className="tiny muted">
              Can’t scan? Enter this key manually: <code>{begin.secret}</code>
            </p>
            <input
              className="code"
              autoFocus
              inputMode="numeric"
              placeholder="123456"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              aria-label="Authenticator code"
            />
            {error && <div className="error">{error}</div>}
            <button className="primary" disabled={busy || code.trim().length < 6}>
              Finish setup
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
