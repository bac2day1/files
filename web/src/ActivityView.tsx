import { useCallback, useEffect, useState } from 'react';
import { ApiError, api, formatAgo, formatSize, formatWhen, type IncomingFile } from './api';
import { I } from './Icons';

interface Item {
  at: number;
  kind: string;
  path: string;
  detail?: string;
}
interface Health {
  expiringSoon: { id: string; path: string; label: string; expiresAt: number; kind: 'share' | 'upload' }[];
  missing: { id: string; path: string; label: string; kind: 'share' | 'upload' }[];
  expired: number;
}

const WORDS: Record<string, string> = {
  upload: 'You uploaded',
  'pass-upload': 'Someone uploaded',
  delete: 'Moved to Trash',
  restore: 'Put back from Trash',
  'restore-version': 'Restored an older version of',
  replace: 'Replaced',
  rename: 'Renamed to',
  move: 'Moved to',
  share: 'Shared',
  'upload-link': 'Upload link for',
  approve: 'Approved',
  reject: 'Rejected',
  'passkey-added': 'Passkey added',
  'passkey-removed': 'Passkey removed',
  'passkey-login': 'Signed in with a passkey',
};

export function ActivityView({ onExpired, notify }: { onExpired: () => void; notify: (text: string, tone?: 'ok' | 'error') => void }) {
  const [feed, setFeed] = useState<{ items: Item[]; health: Health } | null>(null);
  const load = useCallback(async () => {
    try {
      setFeed(await api<{ items: Item[]; health: Health }>('GET', '/api/activity'));
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return onExpired();
      notify((err as Error).message, 'error');
    }
  }, [onExpired, notify]);

  useEffect(() => {
    void load();
  }, [load]);

  const h = feed?.health;
  const allClear = h && h.expiringSoon.length === 0 && h.missing.length === 0;

  return (
    <>
      <h2 className="section">Link health</h2>
      <div className="health">
        {allClear && (
          <div className="health-card ok">
            <I.shield size={26} />
            <div>
              <strong>All links look healthy</strong>
              <span className="muted tiny">{h.expired ? `${h.expired} expired link${h.expired === 1 ? '' : 's'} can be cleared on Shared links.` : 'Nothing expiring this week and nothing pointing at a missing file.'}</span>
            </div>
          </div>
        )}
        {h?.missing.map((m) => (
          <div className="health-card bad" key={m.id}>
            <I.alert size={26} />
            <div>
              <strong>{m.label || m.path || 'Home'}</strong>
              <span className="muted tiny">
                This {m.kind === 'share' ? 'share' : 'upload'} link points at something that no longer exists. Turn it off under Shared links.
              </span>
            </div>
          </div>
        ))}
        {h?.expiringSoon.map((m) => (
          <div className="health-card warn" key={m.id}>
            <I.clock size={26} />
            <div>
              <strong>{m.label || m.path || 'Home'}</strong>
              <span className="muted tiny">
                {m.kind === 'share' ? 'Share' : 'Upload'} link ends {formatWhen(m.expiresAt)}.
              </span>
            </div>
          </div>
        ))}
      </div>

      <h2 className="section">Recent changes</h2>
      <div className="panel list">
        {feed && feed.items.length === 0 && <div className="empty muted">Nothing yet. Your uploads, moves and shares will show up here.</div>}
        {feed?.items.map((a, i) => (
          <div className="item feed" key={`${a.at}-${i}`}>
            <span className="name">
              <span className="muted">{WORDS[a.kind] ?? a.kind}</span> {a.path && <strong>{a.path}</strong>}
              {a.detail && <span className="muted tiny block">{a.detail}</span>}
            </span>
            <span className="muted tiny" title={formatWhen(a.at)}>
              {formatAgo(a.at)}
            </span>
          </div>
        ))}
      </div>
    </>
  );
}
