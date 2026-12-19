import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { api, baseOf, formatAgo, formatSize, formatWhen, parentOf } from './api';
import { FolderTree } from './FolderTree';
import { I } from './Icons';
import { Modal } from './Modals';
import type { Conflict } from './upload';

export function FolderModal({ onClose, onCreate }: { onClose: () => void; onCreate: (name: string) => Promise<void> }) {
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  return (
    <Modal title="New folder" onClose={onClose}>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          try {
            await onCreate(name.trim());
          } catch (err) {
            setError((err as Error).message);
          }
        }}
      >
        <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Folder name" aria-label="Folder name" />
        {error && <div className="error">{error}</div>}
        <div className="modal-actions">
          <button type="button" className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="primary" disabled={!name.trim()}>
            Create
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function RenameModal({ path, isDir, onClose, onRename }: { path: string; isDir: boolean; onClose: () => void; onRename: (name: string) => Promise<void> }) {
  const current = baseOf(path);
  const [name, setName] = useState(current);
  const [error, setError] = useState('');
  const dot = isDir ? -1 : current.lastIndexOf('.');
  return (
    <Modal title={`Rename “${current}”`} onClose={onClose}>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          try {
            await onRename(name.trim());
          } catch (err) {
            setError((err as Error).message);
          }
        }}
      >
        <input
          autoFocus
          value={name}
          aria-label="New name"
          onChange={(e) => setName(e.target.value)}
          onFocus={(e) => e.target.setSelectionRange(0, dot > 0 ? dot : current.length)}
        />
        <p className="tiny muted" style={{ marginTop: 8 }}>
          Links and stars follow the new name automatically.
        </p>
        {error && <div className="error">{error}</div>}
        <div className="modal-actions">
          <button type="button" className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="primary" disabled={!name.trim() || name.trim() === current}>
            Rename
          </button>
        </div>
      </form>
    </Modal>
  );
}

type DateRenameRow = { path: string; name: string; rev: string } | { path: string; reason: string };

const DATE_BATCH_SIZE = 50;

async function dateRenameBatch(items: { path: string }[], apply: boolean) {
  const result = await api<{ rows: DateRenameRow[] }>('POST', '/api/rename-by-date', { items, apply });
  return result.rows;
}

export function DateRenameModal({ paths, onClose, onRenamed }: {
  paths: string[];
  onClose: () => void;
  onRenamed: (message: string) => void;
}) {
  const [rows, setRows] = useState<DateRenameRow[]>([]);
  const [phase, setPhase] = useState<'reading' | 'ready' | 'applying' | 'done'>('reading');
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState('');
  const ready = rows.filter((row) => 'name' in row);
  const busy = phase === 'applying';

  useEffect(() => {
    let live = true;
    const preview = async () => {
      const result: DateRenameRow[] = [];
      for (let i = 0; i < paths.length; i += DATE_BATCH_SIZE) {
        const items = paths.slice(i, i + DATE_BATCH_SIZE).map((path) => ({ path }));
        const batch = await dateRenameBatch(items, false);
        if (!live) return;
        result.push(...batch);
        setProgress(result.length);
      }
      setRows(result);
      setPhase('ready');
    };
    const timer = window.setTimeout(() => void preview().catch((err: Error) => {
      if (live) setError(err.message);
    }), 0);
    return () => { live = false; window.clearTimeout(timer); };
  }, [paths]);

  const apply = async () => {
    setPhase('applying');
    setProgress(0);
    const failed: DateRenameRow[] = [];
    let renamed = 0;
    try {
      for (let i = 0; i < ready.length; i += DATE_BATCH_SIZE) {
        const batch = await dateRenameBatch(ready.slice(i, i + DATE_BATCH_SIZE), true);
        for (const row of batch) {
          if ('reason' in row) failed.push(row);
          else renamed++;
        }
        setProgress(renamed + failed.length);
      }
      if (!failed.length) onClose();
      else {
        setRows(failed);
        setError(`${renamed} renamed. ${failed.length} could not be renamed:`);
      }
    } catch (err) {
      setError(`${(err as Error).message}. Check the file list before trying again.`);
      setRows([]);
    } finally {
      setPhase('done');
      if (renamed) onRenamed(`Renamed ${renamed} file${renamed === 1 ? '' : 's'}`);
    }
  };

  return (
    <Modal title="Rename by date" wide onClose={() => { if (!busy) onClose(); }}>
      {error ? <p className="error" role="alert">{error}</p> : (
        <p role="status" className="muted">
          {phase === 'reading' ? `Reading Date Taken… ${progress} of ${paths.length}` :
            busy ? `Renaming… ${progress} of ${ready.length}` :
              `${ready.length} ready · ${rows.length - ready.length} skipped. Only Date Taken is used.`}
        </p>
      )}
      {rows.length > 0 && (
        <ul className="merge-pairs date-pairs" aria-label="Rename preview">
          {rows.map((row) => (
            <li key={row.path}>
              <span>{row.path}</span>
              <i aria-hidden>→</i>
              {'name' in row ? <span><b>{row.name.slice(0, 10)}</b>{row.name.slice(10)}</span> : <span className="muted">{row.reason}</span>}
            </li>
          ))}
        </ul>
      )}
      <div className="modal-actions">
        <button className="ghost" autoFocus disabled={busy} onClick={onClose}>
          {error || (phase === 'ready' && !ready.length) ? 'Close' : 'Cancel'}
        </button>
        {ready.length > 0 && <button className="primary" disabled={busy} onClick={apply}>
          {busy ? 'Renaming…' : `Rename ${ready.length} file${ready.length === 1 ? '' : 's'}`}
        </button>}
      </div>
    </Modal>
  );
}

export function MoveModal({
  paths,
  version,
  onClose,
  onMove,
}: {
  paths: string[];
  version: number;
  onClose: () => void;
  onMove: (dest: string) => Promise<void>;
}) {
  const [dest, setDest] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const blocked = (p: string) => paths.some((m) => p === m || p.startsWith(`${m}/`)) || paths.every((m) => parentOf(m) === p);
  const title = paths.length === 1 ? `Move “${baseOf(paths[0]!)}”` : `Move ${paths.length} items`;
  return (
    <Modal title={title} onClose={onClose} wide>
      <p className="muted">Pick the folder to move it into.</p>
      <div className="picker">
        <FolderTree current={dest ?? ''} version={version} onSelect={(p) => setDest(p)} disabled={blocked} label="Choose a folder" />
      </div>
      {error && <div className="error">{error}</div>}
      <div className="modal-actions">
        <button className="ghost" onClick={onClose}>
          Cancel
        </button>
        <button
          className="primary"
          disabled={dest === null || busy}
          onClick={async () => {
            setBusy(true);
            try {
              await onMove(dest!);
            } catch (err) {
              setError((err as Error).message);
              setBusy(false);
            }
          }}
        >
          Move here
        </button>
      </div>
    </Modal>
  );
}

export function ConfirmModal({
  title,
  children,
  confirm,
  danger,
  onClose,
  onConfirm,
}: {
  title: string;
  children: ReactNode;
  confirm: string;
  danger?: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  return (
    <Modal title={title} onClose={onClose}>
      <div className="muted modal-body">{children}</div>
      <div className="modal-actions">
        <button className="ghost" onClick={onClose}>
          Cancel
        </button>
        <button className={danger ? 'danger' : 'primary'} autoFocus onClick={onConfirm}>
          {confirm}
        </button>
      </div>
    </Modal>
  );
}

export function ConflictModal({
  names,
  total,
  hasFolders = false,
  onClose,
  onChoose,
}: {
  names: string[];
  total: number;
  hasFolders?: boolean;
  onClose: () => void;
  onChoose: (c: Conflict) => void;
}) {
  return (
    <Modal title={names.length === 1 ? `“${names[0]}” is already here` : `${names.length} ${hasFolders ? 'items' : 'files'} are already here`} onClose={onClose}>
      <p className="muted">
        {names.length > 1 && (
          <>
            {names.slice(0, 3).join(', ')}
            {names.length > 3 ? ` and ${names.length - 3} more` : ''}.{' '}
          </>
        )}
        What should happen with {names.length === 1 ? 'it' : 'them'}?
        {hasFolders && ' A folder is merged: only files inside with the same name follow your choice, everything else is simply added.'}
      </p>
      <div className="choice">
        <button className="opt" onClick={() => onChoose('rename')}>
          <strong>Keep both</strong>
          <small>The new {names.length === 1 ? 'file gets' : 'files get'} a number added, like “name (2)”.</small>
        </button>
        <button className="opt" onClick={() => onChoose('replace')}>
          <strong>Replace</strong>
          <small>The old copy is kept in Version history for a while, so you can bring it back.</small>
        </button>
        <button className="opt" onClick={() => onChoose('skip')}>
          <strong>Skip {names.length === 1 ? 'it' : 'those'}</strong>
          <small>{total > names.length ? `The other ${total - names.length} still upload.` : 'Nothing is uploaded.'}</small>
        </button>
      </div>
      <div className="modal-actions">
        <button className="ghost" onClick={onClose}>
          Cancel upload
        </button>
      </div>
    </Modal>
  );
}

export interface MergeChoice {
  /** Save each upload as the newest version of the photo it matches. */
  merge: boolean;
  /** Copy the matching photo's details (date taken, location, camera) onto the new file. */
  inherit: boolean;
}

export function MergeModal({
  pairs,
  onClose,
  onSkip,
  onChoose,
}: {
  pairs: { upload: string; existing: string }[];
  onClose: () => void;
  onSkip: () => void;
  onChoose: (c: MergeChoice) => void;
}) {
  const [merge, setMerge] = useState(true);
  const [inherit, setInherit] = useState(true);
  const many = pairs.length > 1;
  const kept = merge ? '' : ' It is saved as a separate file, with a number added if the name is taken.';
  return (
    <Modal title={many ? `${pairs.length} photos match photos already here` : `“${pairs[0]!.upload}” matches a photo already here`} onClose={onClose}>
      <p className="muted">Same name, maybe a different file type. Choose what to do with {many ? 'them' : 'it'}.</p>
      <ul className="merge-pairs">
        {pairs.map((p) => (
          <li key={p.upload}>
            <span title={p.upload}>{p.upload}</span>
            <i aria-hidden>→</i>
            <span title={p.existing}>{p.existing}</span>
          </li>
        ))}
      </ul>
      <div className="choice">
        <label>
          <input type="checkbox" checked={merge} onChange={(e) => setMerge(e.target.checked)} />
          <span>
            <strong>Merge as the newest version</strong>
            <small>The photo already here is kept in Version history, and the file type can change to match the new one.{kept}</small>
          </span>
        </label>
        <label>
          <input type="checkbox" checked={inherit} onChange={(e) => setInherit(e.target.checked)} />
          <span>
            <strong>Copy the original’s details</strong>
            <small>Date taken, location, camera settings, tags and descriptions come from the photo already here.</small>
          </span>
        </label>
      </div>
      <div className="modal-actions">
        <button className="ghost" onClick={onClose}>
          Cancel upload
        </button>
        <button className="ghost" onClick={onSkip}>
          Skip {many ? 'these' : 'it'}
        </button>
        <button className="primary" onClick={() => onChoose({ merge, inherit })}>
          {merge ? 'Merge' : inherit ? 'Keep both and copy details' : 'Keep both'}
        </button>
      </div>
    </Modal>
  );
}

export interface ToastData {
  id: number;
  text: string;
  action?: { label: string; run: () => void };
  tone?: 'ok' | 'error';
}

export function Toasts({ toasts, dismiss }: { toasts: ToastData[]; dismiss: (id: number) => void }) {
  return (
    <div className="toasts" aria-live="polite">
      {toasts.map((t) => (
        <div className={`toast ${t.tone ?? ''}`} key={t.id}>
          <span>{t.text}</span>
          {t.action && (
            <button
              className="toast-action"
              onClick={() => {
                t.action!.run();
                dismiss(t.id);
              }}
            >
              {t.action.label}
            </button>
          )}
          <button className="icon-btn tiny-btn" aria-label="Dismiss" onClick={() => dismiss(t.id)}>
            <I.close size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}

export function useToasts() {
  const [toasts, setToasts] = useState<ToastData[]>([]);
  const dismiss = useCallback((id: number) => setToasts((t) => t.filter((x) => x.id !== id)), []);
  const push = useCallback(
    (text: string, opts: Pick<ToastData, 'action' | 'tone'> = {}, ms = 8000) => {
      const id = Date.now() + Math.random();
      setToasts((t) => [...t.slice(-3), { id, text, ...opts }]);
      window.setTimeout(() => dismiss(id), opts.action ? ms : 4500);
    },
    [dismiss],
  );
  return { toasts, push, dismiss };
}
