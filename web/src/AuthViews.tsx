import { startAuthentication, startRegistration } from '@simplewebauthn/browser';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api } from './api';
import { I } from './Icons';

const SIX_DIGITS = /^\d{6}$/;

/** Calls `submit` the moment exactly six digits are typed. Backup codes contain letters, so they still use the button. */
function useAutoSubmit(code: string, busy: boolean, submit: () => void) {
  const sent = useRef('');
  const latest = useRef(submit);
  latest.current = submit;
  useEffect(() => {
    const c = code.replace(/\s/g, '');
    if (!SIX_DIGITS.test(c)) {
      sent.current = '';
      return;
    }
    if (busy || sent.current === c) return;
    sent.current = c;
    latest.current();
  }, [code, busy]);
}

type CodeStatus = { mode: 'open' } | { mode: 'paused'; until: number } | { mode: 'off' };

export function Login({ onDone, passkeys }: { onDone: () => void; passkeys?: boolean }) {
  const canPasskey = !!passkeys && !!window.PublicKeyCredential;
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [showCode, setShowCode] = useState(!canPasskey);
  const [codes, setCodes] = useState<CodeStatus>({ mode: 'open' });
  const [now, setNow] = useState(Date.now());

  const refreshCodes = () =>
    api<{ codes?: CodeStatus }>('GET', '/api/session').then(
      (s) => setCodes(s.codes ?? { mode: 'open' }),
      () => undefined,
    );
  useEffect(() => {
    void refreshCodes();
  }, []);

  const paused = codes.mode === 'paused' && codes.until > now;
  useEffect(() => {
    if (codes.mode !== 'paused') return;
    const t = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(t);
  }, [codes]);

  const codesOpen = codes.mode === 'open' || (codes.mode === 'paused' && !paused);

  const send = async () => {
    setBusy(true);
    setError('');
    try {
      await api('POST', '/api/login', { code: code.replace(/\s/g, '') });
      onDone();
    } catch (err) {
      setError((err as Error).message);
      setCode('');
      setNow(Date.now());
      void refreshCodes();
    } finally {
      setBusy(false);
    }
  };
  useAutoSubmit(code, busy || !codesOpen, () => void send());

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!busy && codesOpen) void send();
  };

  const withPasskey = async () => {
    setBusy(true);
    setError('');
    try {
      const { options, cid } = await api<{ options: Parameters<typeof startAuthentication>[0]['optionsJSON']; cid: string }>('POST', '/api/passkeys/login/options');
      const response = await startAuthentication({ optionsJSON: options });
      await api('POST', '/api/passkeys/login/verify', { cid, response });
      onDone();
    } catch (err) {
      const e = err as Error;
      setError(e.name === 'NotAllowedError' ? 'The passkey prompt was cancelled.' : e.message);
    } finally {
      setBusy(false);
    }
  };

  const wait = codes.mode === 'paused' ? Math.max(1, Math.ceil((codes.until - now) / 60000)) : 0;
  const codeNote =
    codes.mode === 'off'
      ? 'Code sign-in is switched off after too many wrong codes. Use your passkey to turn it back on.'
      : paused
        ? `Code sign-in is paused for about ${wait >= 60 ? `${Math.ceil(wait / 60)} hour${wait > 60 ? 's' : ''}` : `${wait} minute${wait === 1 ? '' : 's'}`} after too many wrong codes.${canPasskey ? ' Your passkey still works.' : ''}`
        : '';

  return (
    <div className="center">
      <form className="panel auth" onSubmit={submit}>
        <div className="logo big">
          <I.folder size={34} />
        </div>
        <h1>Files</h1>
        {canPasskey && (
          <>
            <p className="muted">Sign in with your fingerprint, face or device PIN.</p>
            <button type="button" className="primary icon-text passkey-main" autoFocus disabled={busy} onClick={() => void withPasskey()}>
              <I.key size={20} /> {busy && !showCode ? 'Waiting for your passkey…' : 'Sign in with a passkey'}
            </button>
            {!showCode && codes.mode !== 'off' && (
              <button type="button" className="link-btn" onClick={() => setShowCode(true)}>
                Use an authenticator code instead
              </button>
            )}
          </>
        )}
        {!canPasskey && <p className="muted">Enter the 6-digit code from your authenticator app. It signs you in as soon as the sixth digit is typed.</p>}
        {passkeys && !window.PublicKeyCredential && <p className="tiny muted">This browser can’t use passkeys, so use your authenticator code.</p>}
        {showCode && codes.mode !== 'off' && (
          <div className={canPasskey ? 'code-backup' : 'code-backup plain'}>
            {canPasskey && <p className="muted tiny">Backup: the 6-digit code from your authenticator app signs you in as soon as the sixth digit is typed.</p>}
            <input
              className="code"
              autoFocus={!canPasskey}
              autoComplete="one-time-code"
              inputMode="text"
              placeholder="123456"
              value={code}
              disabled={!codesOpen}
              onChange={(e) => setCode(e.target.value)}
              aria-label="Authenticator code"
            />
            <button className={canPasskey ? 'ghost' : 'primary'} disabled={busy || !codesOpen || code.trim().length < 6}>
              {busy ? 'Checking…' : 'Sign in with code'}
            </button>
            <p className="tiny muted">Lost your phone? Type one of your backup codes instead, then press Sign in.</p>
          </div>
        )}
        {codeNote && <div className="warn-note">{codeNote}</div>}
        {error && !codeNote && <div className="error">{error}</div>}
      </form>
    </div>
  );
}

/** Where an invited person lands from the link the owner sent them: they pick a passkey and they are in. */
export function Invite({ token, onDone }: { token: string; onDone: () => void }) {
  const [who, setWho] = useState<string | null>(null);
  const [bad, setBad] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const supported = !!window.PublicKeyCredential;

  useEffect(() => {
    api<{ name: string }>('GET', `/api/invite/${encodeURIComponent(token)}`).then(
      (r) => setWho(r.name),
      (e: Error) => setBad(e.message),
    );
  }, [token]);

  const leave = () => {
    history.replaceState(null, '', '/');
    onDone();
  };

  const create = async () => {
    setBusy(true);
    setError('');
    try {
      const { options, cid } = await api<{ options: Parameters<typeof startRegistration>[0]['optionsJSON']; cid: string }>('POST', '/api/invite/options', { token });
      const response = await startRegistration({ optionsJSON: options });
      await api('POST', '/api/invite/verify', { token, cid, response, name: 'This device' });
      leave();
    } catch (err) {
      const e = err as Error;
      setError(e.name === 'NotAllowedError' ? 'The passkey prompt was cancelled. Nothing was set up.' : e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="center">
      <div className="panel auth">
        <div className="logo big">
          <I.folder size={34} />
        </div>
        {bad ? (
          <>
            <h1>Invite not valid</h1>
            <div className="error">{bad}</div>
            <button className="ghost" onClick={leave}>
              Go to sign in
            </button>
          </>
        ) : who === null ? (
          <p className="muted">Checking your invite…</p>
        ) : (
          <>
            <h1>Welcome, {who}</h1>
            <p className="muted">Your own private space is ready. Create a passkey (your fingerprint, face or device PIN) and you are in. It is the only way you sign in, so use a device you keep.</p>
            {supported ? (
              <button className="primary icon-text passkey-main" autoFocus disabled={busy} onClick={() => void create()}>
                <I.key size={20} /> {busy ? 'Waiting for your passkey…' : 'Create my passkey'}
              </button>
            ) : (
              <div className="warn-note">This browser can’t make passkeys. Open this link in a current browser on your phone or computer.</div>
            )}
            {error && <div className="error">{error}</div>}
          </>
        )}
      </div>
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

  const confirm = () =>
    run(async () => setBackup((await api<{ backupCodes: string[] }>('POST', '/api/setup/confirm', { setupKey: key, code: code.replace(/\s/g, '') })).backupCodes));
  useAutoSubmit(begin ? code : '', busy, () => void confirm());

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
              void confirm();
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
