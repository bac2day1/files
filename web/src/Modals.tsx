import { useEffect, useState, type ReactNode } from 'react';
import { api } from './api';

export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-label={title}>
        <h2>{title}</h2>
        {children}
      </div>
    </div>
  );
}

export function CopyField({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="copy">
      <input readOnly value={value} onFocus={(e) => e.target.select()} aria-label="Link" />
      <button
        className="primary"
        onClick={async () => {
          await navigator.clipboard.writeText(value);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        }}
      >
        {copied ? 'Copied ✓' : 'Copy'}
      </button>
    </div>
  );
}

const SHARE_OPTIONS = [
  { label: 'Never expires', value: null },
  { label: '1 hour', value: 3600 },
  { label: '1 day', value: 86400 },
  { label: '7 days', value: 7 * 86400 },
  { label: '30 days', value: 30 * 86400 },
];

const PASS_OPTIONS = [
  { label: '15 minutes', value: 900 },
  { label: '1 hour', value: 3600 },
  { label: '1 day', value: 86400 },
  { label: '7 days', value: 7 * 86400 },
];

function baseName(path: string) {
  return path.split('/').pop() ?? path;
}

export function ShareModal({ path, isFolder, onClose }: { path: string; isFolder: boolean; onClose: () => void }) {
  const [expiry, setExpiry] = useState<number | null>(null);
  const [label, setLabel] = useState('');
  const [url, setUrl] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const create = async () => {
    setBusy(true);
    setError('');
    try {
      const res = await api<{ url: string }>('POST', '/api/shares', { path, expiresInSeconds: expiry, label });
      setUrl(res.url);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={`Share “${baseName(path)}”`} onClose={onClose}>
      {url ? (
        <>
          <p className="muted">
            Anyone with this link can {isFolder ? 'browse and download this folder' : 'view this file'}. You can turn it off any time under Shared links.
          </p>
          <CopyField value={url} />
          <div className="modal-actions">
            <button className="ghost" onClick={onClose}>
              Done
            </button>
          </div>
        </>
      ) : (
        <>
          <label className="field">
            <span>Link lasts</span>
            <select value={expiry ?? ''} onChange={(e) => setExpiry(e.target.value === '' ? null : Number(e.target.value))}>
              {SHARE_OPTIONS.map((o) => (
                <option key={o.label} value={o.value ?? ''}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Note to yourself (optional)</span>
            <input value={label} maxLength={80} onChange={(e) => setLabel(e.target.value)} placeholder="e.g. Sent to Sam" />
          </label>
          {error && <div className="error">{error}</div>}
          <div className="modal-actions">
            <button className="ghost" onClick={onClose}>
              Cancel
            </button>
            <button className="primary" disabled={busy} onClick={create}>
              Create link
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}

export function PassModal({ path, onClose }: { path: string; onClose: () => void }) {
  const [duration, setDuration] = useState(3600);
  const [label, setLabel] = useState('');
  const [result, setResult] = useState<{ url: string; expiresAt: number } | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const create = async () => {
    setBusy(true);
    setError('');
    try {
      setResult(await api<{ url: string; expiresAt: number }>('POST', '/api/passes', { path, expiresInSeconds: duration, label }));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={`Let people upload to “${baseName(path)}”`} onClose={onClose}>
      {result ? (
        <>
          <p className="muted">
            Send this link to the people you trust. They can add files (not see or change anything else) until{' '}
            <strong>{new Date(result.expiresAt).toLocaleString()}</strong>.
          </p>
          <CopyField value={result.url} />
          <div className="modal-actions">
            <button className="ghost" onClick={onClose}>
              Done
            </button>
          </div>
        </>
      ) : (
        <>
          <p className="muted">Creates a private upload link that stops working by itself when the time is up.</p>
          <label className="field">
            <span>Upload window</span>
            <select value={duration} onChange={(e) => setDuration(Number(e.target.value))}>
              {PASS_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Title shown to uploaders (optional)</span>
            <input value={label} maxLength={80} onChange={(e) => setLabel(e.target.value)} placeholder="e.g. Send me your photos" />
          </label>
          {error && <div className="error">{error}</div>}
          <div className="modal-actions">
            <button className="ghost" onClick={onClose}>
              Cancel
            </button>
            <button className="primary" disabled={busy} onClick={create}>
              Create upload link
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}
