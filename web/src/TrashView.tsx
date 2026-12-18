import { useCallback, useEffect, useState } from 'react';
import { ApiError, api, formatAgo, formatSize, formatWhen, type TrashEntry } from './api';
import { ConfirmModal } from './Dialogs';
import { FileTile, I } from './Icons';
import { useOnLive } from './live';
import { Modal } from './Modals';

interface TrashData {
  items: TrashEntry[];
  trashDays: number;
  totalBytes: number;
}

const KEEP = [
  { label: '7 days', days: 7 },
  { label: '30 days', days: 30 },
  { label: '90 days', days: 90 },
  { label: 'Until I empty it', days: 0 },
];

const daysLeft = (purgeAt: number | null) => {
  if (purgeAt === null) return 'Kept until you delete it';
  const d = Math.ceil((purgeAt - Date.now()) / 86400000);
  return d <= 0 ? 'Going away today' : `Gone in ${d} day${d === 1 ? '' : 's'}`;
};

interface EarlierCopy {
  id: string;
  savedAt: number;
  replacedAt: number;
  size: number;
  photoNote?: string;
  photoExt?: string;
}

/** Older copies of a deleted file, so you can pick one to put back instead of the last one. */
function EarlierCopies({ item, onClose, onPick }: { item: TrashEntry; onClose: () => void; onPick: (id: string) => void }) {
  const [copies, setCopies] = useState<EarlierCopy[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    api<{ versions: EarlierCopy[] }>('GET', `/api/trash/${item.id}/versions`).then((r) => setCopies(r.versions), (err: Error) => setError(err.message));
  }, [item.id]);
  return (
    <Modal title={`Earlier copies · ${item.name}`} onClose={onClose}>
      {error && <div className="error">{error}</div>}
      {!copies && !error && <p className="muted">Loading…</p>}
      {copies && (
        <>
          <p className="muted tiny">Putting back the last copy is the “Put back” button. Pick an older one here and it comes back as the file, with the last copy and anything newer removed from its history.</p>
          <div className="list">
            {copies.map((c, i) => (
              <div className="item" key={c.id}>
                <span className="name">
                  {c.photoNote ?? (i === copies.length - 1 ? 'Original' : 'Earlier copy')}
                  <span className="muted tiny block">
                    {formatSize(c.size)} · saved {formatWhen(c.savedAt)}
                  </span>
                </span>
                <span className="row-actions always">
                  <a className="btn ghost small" href={`/api/trash/${item.id}/versions/download?version=${c.id}`}>
                    Download
                  </a>
                  <button className="primary small" onClick={() => onPick(c.id)}>
                    Put this one back
                  </button>
                </span>
              </div>
            ))}
            {copies.length === 0 && <p className="muted tiny pad">No earlier copies are left.</p>}
          </div>
        </>
      )}
      <div className="modal-actions">
        <button className="ghost" onClick={onClose}>
          Close
        </button>
      </div>
    </Modal>
  );
}

export function TrashView({ onExpired, onChanged, notify }: { onExpired: () => void; onChanged: () => void; notify: (text: string, tone?: 'ok' | 'error') => void }) {
  const [data, setData] = useState<TrashData | null>(null);
  const [confirm, setConfirm] = useState<{ kind: 'one'; item: TrashEntry } | { kind: 'all' } | null>(null);
  const [shorten, setShorten] = useState<number | null>(null);
  const [copies, setCopies] = useState<TrashEntry | null>(null);
  const [tidy, setTidy] = useState<{ records: number; strays: number; bytes: number; kept: number } | null>(null);

  const scanVersions = async () => {
    try {
      const r = await api<{ records: number; strays: number; bytes: number; kept: number }>('POST', '/api/versions/cleanup', { dryRun: true });
      if (r.records + r.strays === 0) notify(`Nothing to clean up. ${r.kept} saved earlier ${r.kept === 1 ? 'copy differs' : 'copies differ'} from the current file and still belong to files you have.`);
      else setTidy(r);
    } catch (err) {
      notify((err as Error).message, 'error');
    }
  };

  const cleanVersions = async () => {
    setTidy(null);
    try {
      const r = await api<{ records: number; strays: number; bytes: number; kept: number }>('POST', '/api/versions/cleanup', { dryRun: false });
      notify(`Cleaned up ${r.records + r.strays} leftover ${r.records + r.strays === 1 ? 'copy' : 'copies'}, freeing ${formatSize(r.bytes)}`);
      await load();
    } catch (err) {
      notify((err as Error).message, 'error');
    }
  };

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
  useOnLive(load);

  const restore = async (t: TrashEntry, version?: string) => {
    try {
      const r = await api<{ path: string }>('POST', `/api/trash/${t.id}/restore`, version ? { version } : undefined);
      setCopies(null);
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

  const shortens = (d: number) => !!data && d !== 0 && (data.trashDays === 0 || d < data.trashDays);

  const pickDays = (d: number) => {
    if (!data || d === data.trashDays) return;
    if (shortens(d)) setShorten(d);
    else void saveDays(d);
  };

  const saveDays = async (d: number) => {
    if (!data || d === data.trashDays) return;
    const before = data.trashDays;
    setData({ ...data, trashDays: d });
    try {
      await api('PUT', '/api/settings', { trashDays: d });
      notify(d === 0 ? 'Deleted items will stay until you empty the trash' : `Deleted items will clear out after ${d} days`);
    } catch (err) {
      setData((cur) => (cur ? { ...cur, trashDays: before } : cur));
      notify((err as Error).message, 'error');
    }
    await load();
  };

  const items = data?.items ?? [];
  return (
    <>
      <div className="search-head">
        <h1 className="page-title">Trash</h1>
        <span className="row-actions always">
          <button className="btn ghost small" onClick={() => void scanVersions()} title="Find saved earlier copies that are leftovers (file gone, or identical to the current file) and remove them">
            Clean up old copies
          </button>
          {items.length > 0 && (
            <button className="danger" onClick={() => setConfirm({ kind: 'all' })}>
              Empty trash
            </button>
          )}
        </span>
      </div>
      <p className="muted lead">
        {data?.trashDays === 0
          ? 'Deleted items stay here until you remove them.'
          : `Deleted items stay here for ${data?.trashDays ?? 30} days, then clear out by themselves.`}
        {data && items.length > 0 && ` Using ${formatSize(data.totalBytes)}.`}
      </p>
      {data && (
        <div className="filters trash-keep">
          <span className="filter-label">Keep for</span>
          <div className="seg" role="group" aria-label="Keep deleted items for">
            {KEEP.map((k) => (
              <button key={k.days} className={data.trashDays === k.days ? 'on' : ''} aria-pressed={data.trashDays === k.days} onClick={() => pickDays(k.days)}>
                {k.label}
              </button>
            ))}
          </div>
          {!KEEP.some((k) => k.days === data.trashDays) && <span className="muted tiny">Currently {data.trashDays} days.</span>}
        </div>
      )}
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
            {t.versions > 0 &&
              (t.type === 'file' ? (
                <button className="btn ghost small" onClick={() => setCopies(t)}>
                  {t.versions} earlier {t.versions === 1 ? 'copy' : 'copies'}
                </button>
              ) : (
                <span className="muted tiny">
                  {t.versions} earlier {t.versions === 1 ? 'copy' : 'copies'} kept
                </span>
              ))}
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
      {tidy && (
        <ConfirmModal title="Clean up old copies?" confirm="Clean up" danger onClose={() => setTidy(null)} onConfirm={() => void cleanVersions()}>
          Found {tidy.records + tidy.strays} saved earlier {tidy.records + tidy.strays === 1 ? 'copy' : 'copies'} ({formatSize(tidy.bytes)}) whose file is gone and isn’t in Trash, that a “go back” left behind, or that are identical to the current file. Removing them can’t be undone. Files and Trash are not touched.
        </ConfirmModal>
      )}
      {copies && <EarlierCopies item={copies} onClose={() => setCopies(null)} onPick={(id) => void restore(copies, id)} />}
      {shorten !== null && (
        <ConfirmModal
          title={`Keep deleted items for ${shorten} days?`}
          confirm="Shorten it"
          danger
          onClose={() => setShorten(null)}
          onConfirm={() => {
            const d = shorten;
            setShorten(null);
            void saveDays(d);
          }}
        >
          Anything that has already been in the trash longer than {shorten} days will be removed for good the next time the trash is cleaned up. This can’t be undone.
        </ConfirmModal>
      )}
      {confirm && (
        <ConfirmModal
          title={confirm.kind === 'all' ? 'Empty the trash?' : `Delete “${confirm.item.name}” forever?`}
          confirm={confirm.kind === 'all' ? 'Empty trash' : 'Delete forever'}
          danger
          onClose={() => setConfirm(null)}
          onConfirm={() => void remove()}
        >
          This can’t be undone.{(confirm.kind === 'all' ? items.some((t) => t.versions > 0) : confirm.item.versions > 0) && ' Earlier copies of deleted files are removed too.'}
        </ConfirmModal>
      )}
    </>
  );
}
