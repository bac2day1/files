import { useCallback, useEffect, useState } from 'react';
import { ApiError, api, formatWhen, type PassLink, type ShareLink } from './api';
import { FileTile, I } from './Icons';
import { CopyField, Modal, QrPanel } from './Modals';

interface Links {
  shares: ShareLink[];
  passes: PassLink[];
}

export function LinksView({ onExpired }: { onExpired: () => void }) {
  const [links, setLinks] = useState<Links | null>(null);
  const [error, setError] = useState('');
  const [show, setShow] = useState<{ url: string; name: string; qr?: boolean } | null>(null);

  const load = useCallback(async () => {
    try {
      setLinks(await api<Links>('GET', '/api/links'));
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return onExpired();
      setError((err as Error).message);
    }
  }, [onExpired]);

  useEffect(() => {
    void load();
  }, [load]);

  const revoke = async (kind: 'shares' | 'passes', id: string) => {
    await api('DELETE', `/api/${kind}/${id}`);
    await load();
  };

  const shares = links?.shares.filter((s) => s.label !== '__preview') ?? [];
  const passes = links?.passes ?? [];

  const status = (expiresAt: number | null, expired: boolean) =>
    expired ? <span className="badge off">Expired</span> : expiresAt === null ? <span className="badge on">No expiry</span> : <span className="badge on">Until {formatWhen(expiresAt)}</span>;

  return (
    <>
      {error && <div className="error banner">{error}</div>}
      <h1 className="page-title">Shared links</h1>
      <h2 className="section">Share links</h2>
      <div className="panel list">
        {links && shares.length === 0 && <div className="empty muted">No share links yet. Use the link button next to a file or folder.</div>}
        {shares.map((s) => (
          <div className="item links" key={s.id}>
            <FileTile name={s.path.split('/').pop() ?? ''} isDir={s.kind === 'folder'} size={44} />
            <span className="name">
              {s.label || s.path}
              {s.label && <span className="muted"> · {s.path}</span>}
              {s.kind === 'missing' && <span className="badge off">File missing</span>}
            </span>
            {status(s.expiresAt, s.expired)}
            <span className="row-actions always">
              {!s.expired && (
                <>
                  <button className="btn ghost small icon-text" onClick={() => setShow({ url: s.url, name: s.label || s.path || 'Home' })}>
                    <I.link size={18} /> Link
                  </button>
                  <button className="act" aria-label="Show QR code" title="QR code" onClick={() => setShow({ url: s.url, name: s.label || s.path || 'Home', qr: true })}>
                    <I.qr size={22} />
                  </button>
                </>
              )}
              <button className="danger small" onClick={() => void revoke('shares', s.id)}>
                Turn off
              </button>
            </span>
          </div>
        ))}
      </div>

      <h2 className="section">Upload links</h2>
      <div className="panel list">
        {links && passes.length === 0 && <div className="empty muted">No upload links. Use “Upload link” on a folder.</div>}
        {passes.map((p) => (
          <div className="item links" key={p.id}>
            <span className="tile tile-upload" style={{ width: 44, height: 44, ['--tile' as string]: '#7c5cff' }}>
              <I.inbox size={26} />
            </span>
            <span className="name">
              {p.label || p.path || 'Home'}
              {p.label && <span className="muted"> · {p.path || 'Home'}</span>}
              <span className="muted tiny block">
                {p.allowedTypes ? `Only ${p.allowedTypes.join(', ')}` : 'Any allowed file type'}
                {p.message ? ` · “${p.message}”` : ''}
              </span>
            </span>
            {p.approval && <span className="badge warn">Needs your OK</span>}
            {status(p.expiresAt, p.expired)}
            <span className="row-actions always">
              {!p.expired && (
                <>
                  <button className="btn ghost small icon-text" onClick={() => setShow({ url: p.url, name: p.label || p.path || 'Home' })}>
                    <I.link size={18} /> Link
                  </button>
                  <button className="act" aria-label="Show QR code" title="QR code" onClick={() => setShow({ url: p.url, name: p.label || p.path || 'Home', qr: true })}>
                    <I.qr size={22} />
                  </button>
                </>
              )}
              <button className="danger small" onClick={() => void revoke('passes', p.id)}>
                {p.expired ? 'Remove' : 'Turn off'}
              </button>
            </span>
          </div>
        ))}
      </div>

      {show && (
        <Modal title={show.name} onClose={() => setShow(null)}>
          <CopyField value={show.url} />
          {show.qr && <QrPanel url={show.url} name={show.name} />}
          <div className="modal-actions">
            <button className="ghost" onClick={() => setShow(null)}>
              Close
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}
