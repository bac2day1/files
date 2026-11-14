import { useCallback, useEffect, useState } from 'react';
import { ApiError, api, formatAgo, formatSize, formatWhen, type TrashEntry } from './api';
import { ConfirmModal } from './Dialogs';
import { FileTile, I } from './Icons';

interface TrashData {
  items: TrashEntry[];
  trashDays: number;
  totalBytes: number;
}

const daysLeft = (purgeAt: number | null) => {
  if (purgeAt === null) return 'Kept until you delete it';
  const d = Math.ceil((purgeAt - Date.now()) / 86400000);
  return d <= 0 ? 'Going away today' : `Gone in ${d} day${d === 1 ? '' : 's'}`;
};

export function TrashView({ onExpired, onChanged, notify }: { onExpired: () => void; onChanged: () => void; notify: (text: string, tone?: 'ok' | 'error') => void }) {
  const [data, setData] = useState<TrashData | null>(null);
  const [confirm, setConfirm] = useState<{ kind: 'one'; item: TrashEntry } | { kind: 'all' } | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await api<TrashData>('GET', '/api/trash'));
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return onExpired();
      notify((err as Error).message, 'error');
    }
  }, [onExpired, notify]);

  useEffect(() => {
    void load();
  }, [load]);

  const restore = async (t: TrashEntry) => {
    try {
      const r = await api<{ path: string }>('POST', `/api/trash/${t.id}/restore`);
      notify(`Put back as “${r.path}”`);
      onChanged();
      await load();
    } catch (err) {
      notify((err as Error).message, 'error');
    }
  };

  const remove = async () => {
    if (!confirm) return;
    try {
      if (confirm.kind === 'one') await api('DELETE', `/api/trash/${confirm.item.id}`);
      else await api('DELETE', '/api/trash');
    } catch (err) {
      notify((err as Error).message, 'error');
    }
    setConfirm(null);
    await load();
  };

  const items = data?.items ?? [];
  return (
    <>
      <div className="search-head">
        <h1 className="page-title">Trash</h1>
        {items.length > 0 && (
          <button className="danger" onClick={() => setConfirm({ kind: 'all' })}>
            Empty trash
          </button>
        )}
      </div>
      <p className="muted lead">
        {data?.trashDays === 0
          ? 'Deleted items stay here until you remove them.'
          : `Deleted items stay here for ${data?.trashDays ?? 30} days, then clear out by themselves. You can change this in Settings.`}
        {data && items.length > 0 && ` Using ${formatSize(data.totalBytes)}.`}
      </p>
      <div className="panel list">
        {data && items.length === 0 && (
          <div className="empty">
            <I.trash size={32} />
            <strong>Trash is empty</strong>
            <span className="muted">Anything you delete lands here first, so mistakes are easy to undo.</span>
          </div>
        )}
        {items.map((t) => (
          <div className="item" key={t.id}>
            <FileTile name={t.name} isDir={t.type === 'dir'} size={44} />
            <span className="name">
              {t.name}
              <span className="muted tiny block">
                From {t.path.includes('/') ? t.path.split('/').slice(0, -1).join(' / ') : 'Home'} · deleted <span title={formatWhen(t.deletedAt)}>{formatAgo(t.deletedAt)}</span>
              </span>
            </span>
            <span className="muted tiny">{t.type === 'dir' ? '' : formatSize(t.size)}</span>
            <span className="badge off">{daysLeft(t.purgeAt)}</span>
            <span className="row-actions always">
              <button className="btn ghost small icon-text" onClick={() => void restore(t)}>
                <I.restore size={18} /> Put back
              </button>
              <button className="act danger-act" aria-label={`Delete ${t.name} forever`} title="Delete forever" onClick={() => setConfirm({ kind: 'one', item: t })}>
                <I.trash />
              </button>
            </span>
          </div>
        ))}
      </div>
      {confirm && (
        <ConfirmModal
          title={confirm.kind === 'all' ? 'Empty the trash?' : `Delete “${confirm.item.name}” forever?`}
          confirm={confirm.kind === 'all' ? 'Empty trash' : 'Delete forever'}
          danger
          onClose={() => setConfirm(null)}
          onConfirm={() => void remove()}
        >
          This can’t be undone.
        </ConfirmModal>
      )}
    </>
  );
}
