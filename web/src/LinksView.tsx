import { useCallback, useEffect, useState } from 'react';
import { ApiError, api, formatWhen, type PassLink, type ShareLink } from './api';
import { CopyField, Modal } from './Modals';

interface Links {
  shares: ShareLink[];
  passes: PassLink[];
}

export function LinksView({ onExpired }: { onExpired: () => void }) {
  const [links, setLinks] = useState<Links | null>(null);
  const [error, setError] = useState('');
  const [show, setShow] = useState<string | null>(null);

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
      <h2 className="section">Share links</h2>
      <div className="panel list">
        {links && shares.length === 0 && <div className="empty muted">No share links yet. Use the 🔗 button next to a file or folder.</div>}
        {shares.map((s) => (
          <div className="item links" key={s.id}>
            <span className="icon">{s.kind === 'folder' ? '📁' : '📄'}</span>
            <span className="name">
              {s.label || s.path}
              {s.label && <span className="muted"> · {s.path}</span>}
              {s.kind === 'missing' && <span className="badge off">File missing</span>}
            </span>
            {status(s.expiresAt, s.expired)}
            <span className="row-actions">
              <button className="ghost small" onClick={() => setShow(s.url)}>
                Show link
              </button>
              <button className="danger small" onClick={() => void revoke('shares', s.id)}>
                Turn off
              </button>
            </span>
          </div>
        ))}
      </div>

      <h2 className="section">Upload links</h2>
      <div className="panel list">
        {links && passes.length === 0 && <div className="empty muted">No upload links. Use the 📥 button next to a folder.</div>}
        {passes.map((p) => (
          <div className="item links" key={p.id}>
            <span className="icon">📥</span>
            <span className="name">
              {p.label || p.path}
              {p.label && <span className="muted"> · {p.path}</span>}
            </span>
            {status(p.expiresAt, p.expired)}
            <span className="row-actions">
              {!p.expired && (
                <button className="ghost small" onClick={() => setShow(p.url)}>
                  Show link
                </button>
              )}
              <button className="danger small" onClick={() => void revoke('passes', p.id)}>
                {p.expired ? 'Remove' : 'Turn off'}
              </button>
            </span>
          </div>
        ))}
      </div>

      {show && (
        <Modal title="Link" onClose={() => setShow(null)}>
          <CopyField value={show} />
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
