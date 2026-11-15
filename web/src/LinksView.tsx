import { useCallback, useEffect, useState } from 'react';
import { ApiError, api, formatWhen, type LinkStats, type PassLink, type ShareLink } from './api';
import { ConfirmModal } from './Dialogs';
import { FileTile, I } from './Icons';
import { useOnLive } from './live';
import { LinkModal } from './Modals';
import { Spark, StatsModal, StatsView, compactCount, type StatsScope } from './StatsView';

interface Links {
  shares: ShareLink[];
  passes: PassLink[];
}

function StatsButton({ stats, name, onClick }: { stats: LinkStats; name: string; onClick: () => void }) {
  const word = stats.views === 1 ? 'view' : 'views';
  return (
    <button className="link-stats" aria-label={`Stats for ${name}: ${stats.views} ${word} in all`} title={`${stats.views} ${word} in all. The bars show the last 14 days. Click for the full stats.`} onClick={onClick}>
      <Spark days={stats.spark} />
      <span>{compactCount(stats.views)}</span>
      <small>{word}</small>
    </button>
  );
}

export function LinksView({ onExpired }: { onExpired: () => void }) {
  const [links, setLinks] = useState<Links | null>(null);
  const [error, setError] = useState('');
  const [show, setShow] = useState<{ url: string; name: string } | null>(null);
  const [confirming, setConfirming] = useState<{ kind: 'shares' | 'passes'; id: string; name: string; expired: boolean } | null>(null);
  const [stats, setStats] = useState<{ scope: StatsScope; title: string } | null>(null);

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
    // Visits don't announce themselves, so the per-link counts catch up every half minute.
    const timer = setInterval(() => !document.hidden && void load(), 30_000);
    return () => clearInterval(timer);
  }, [load]);
  useOnLive(load);

  const revoke = async () => {
    if (!confirming) return;
    const { kind, id } = confirming;
    setConfirming(null);
    try {
      await api('DELETE', `/api/${kind}/${id}`);
    } catch (err) {
      setError((err as Error).message);
    }
    await load();
  };

  const shares = links?.shares.filter((s) => s.label !== '__preview') ?? [];
  const passes = links?.passes ?? [];

  const status = (expiresAt: number | null, expired: boolean) =>
    expired ? <span className="badge off">Expired</span> : expiresAt === null ? <span className="badge on">No expiry</span> : <span className="badge on">Until {formatWhen(expiresAt)}</span>;

  return (
    <>
      {error && <div className="error banner">{error}</div>}
      <h2 className="section">Visits</h2>
      <div className="panel stats-overview">
        <StatsView scope={{ kind: 'all' }} brief onOpen={(scope, title) => setStats({ scope, title })} onMore={() => setStats({ scope: { kind: 'all' }, title: 'All links' })} />
      </div>
      <h2 className="section">Share links</h2>
      <div className="panel list">
        {links && shares.length === 0 && <div className="empty muted">No share links yet. Use the share button next to a file or folder.</div>}
        {shares.map((s) => (
          <div className="item links" key={s.id}>
            {s.kind === 'selection' ? (
              <span className="tile tile-upload" style={{ width: 44, height: 44, ['--tile' as string]: '#16a085' }} role="img" aria-label="Picked items">
                <I.list size={26} />
              </span>
            ) : (
              <FileTile name={s.path.split('/').pop() ?? ''} isDir={s.kind === 'folder'} size={44} />
            )}
            <span className="name">
              {s.label || (s.kind === 'selection' ? `${s.names?.length ?? 0} picked items` : s.path)}
              {s.label && s.kind !== 'selection' && <span className="muted"> · {s.path}</span>}
              {s.kind === 'selection' && (
                <span className="muted tiny block">
                  From {s.path || 'Home'}: {(s.names ?? []).slice(0, 3).join(', ')}
                  {(s.names?.length ?? 0) > 3 ? ` and ${(s.names?.length ?? 0) - 3} more` : ''}
                </span>
              )}
              {s.kind === 'missing' && <span className="badge off">File missing</span>}
            </span>
            {status(s.expiresAt, s.expired)}
            <span className="row-actions always">
              <StatsButton stats={s.stats} name={s.label || s.path || 'Home'} onClick={() => setStats({ scope: { kind: 'link', id: s.id }, title: s.label || s.path.split('/').pop() || 'Home' })} />
              {!s.expired && (
                <button className="btn ghost small icon-text" aria-label="Share this link" onClick={() => setShow({ url: s.url, name: s.label || s.path || 'Home' })}>
                  <I.link size={18} /> <span className="lbl">Share</span>
                </button>
              )}
              <button
                className="danger small icon-only"
                aria-label="Remove this share link"
                title="Remove link"
                onClick={() => setConfirming({ kind: 'shares', id: s.id, name: s.label || s.path || 'Home', expired: s.expired })}
              >
                <I.trash size={18} />
              </button>
            </span>
          </div>
        ))}
      </div>

      <h2 className="section">File requests</h2>
      <div className="panel list">
        {links && passes.length === 0 && <div className="empty muted">No file requests yet. Use “Request files” on a folder.</div>}
        {passes.map((p) => (
          <div className="item links" key={p.id}>
            <span className="tile tile-upload" style={{ width: 44, height: 44, ['--tile' as string]: '#7c5cff' }}>
              <I.folderUp size={26} />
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
              <StatsButton stats={p.stats} name={p.label || p.path || 'Home'} onClick={() => setStats({ scope: { kind: 'link', id: p.id, request: true }, title: p.label || p.path.split('/').pop() || 'Home' })} />
              {!p.expired && (
                <button className="btn ghost small icon-text" aria-label="Share this link" onClick={() => setShow({ url: p.url, name: p.label || p.path || 'Home' })}>
                  <I.link size={18} /> <span className="lbl">Share</span>
                </button>
              )}
              <button
                className="danger small icon-only"
                aria-label="Remove this file request"
                title="Remove link"
                onClick={() => setConfirming({ kind: 'passes', id: p.id, name: p.label || p.path || 'Home', expired: p.expired })}
              >
                <I.trash size={18} />
              </button>
            </span>
          </div>
        ))}
      </div>

      {show && <LinkModal url={show.url} name={show.name} onClose={() => setShow(null)} />}
      {stats && <StatsModal scope={stats.scope} title={stats.title} onClose={() => setStats(null)} />}
      {confirming && (
        <ConfirmModal title="Remove this link?" confirm="Remove link" danger onClose={() => setConfirming(null)} onConfirm={() => void revoke()}>
          {confirming.expired
            ? `“${confirming.name}” has already expired. Removing it just tidies it off this list.`
            : `Anyone who has the link to “${confirming.name}” will stop being able to use it straight away. This can’t be undone, but you can always make a new link.`}
        </ConfirmModal>
      )}
    </>
  );
}
