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
  onClose,
  onChoose,
}: {
  names: string[];
  total: number;
  onClose: () => void;
  onChoose: (c: Conflict) => void;
}) {
  return (
    <Modal title={names.length === 1 ? `“${names[0]}” is already here` : `${names.length} files are already here`} onClose={onClose}>
      <p className="muted">
        {names.length > 1 && (
          <>
            {names.slice(0, 3).join(', ')}
            {names.length > 3 ? ` and ${names.length - 3} more` : ''}.{' '}
          </>
        )}
        What should happen with {names.length === 1 ? 'it' : 'them'}?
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

interface Version {
  id: string;
  savedAt: number;
  replacedAt: number;
  size: number;
}

export function VersionsModal({ path, onClose, onChanged }: { path: string; onClose: () => void; onChanged: () => void }) {
  const [data, setData] = useState<{ versions: Version[]; current: { size: number; mtime: number } } | null>(null);
  const [error, setError] = useState('');
  const load = async () => {
    try {
      setData(await api('GET', `/api/versions?path=${encodeURIComponent(path)}`));
    } catch (err) {
      setError((err as Error).message);
    }
  };
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path]);
  const q = encodeURIComponent(path);
  return (
    <Modal title={`Version history · ${baseOf(path)}`} onClose={onClose} wide>
      {error && <div className="error">{error}</div>}
      {data && (
        <>
          <div className="ver current">
            <span>
              <strong>Current</strong>
              <small className="muted">
                {formatSize(data.current.size)} · {formatWhen(data.current.mtime)}
              </small>
            </span>
          </div>
          {data.versions.length === 0 && <p className="muted">No earlier copies yet. When you upload a file and choose “Replace”, the old one is kept here.</p>}
          {data.versions.map((v) => (
            <div className="ver" key={v.id}>
              <span>
                <strong>Replaced {formatAgo(v.replacedAt)}</strong>
                <small className="muted">
                  {formatSize(v.size)} · saved {formatWhen(v.savedAt)}
                </small>
              </span>
              <span className="row-actions">
                <a className="btn ghost small" href={`/api/versions/download?path=${q}&id=${v.id}`}>
                  Download
                </a>
                <button
                  className="ghost small"
                  onClick={async () => {
                    try {
                      await api('POST', '/api/versions/restore', { path, id: v.id });
                      onChanged();
                      await load();
                    } catch (err) {
                      setError((err as Error).message);
                    }
                  }}
                >
                  Restore
                </button>
                <button
                  className="icon-btn"
                  aria-label="Delete this copy"
                  title="Delete this copy"
                  onClick={async () => {
                    await api('DELETE', `/api/versions?path=${q}&id=${v.id}`).catch((err: Error) => setError(err.message));
                    await load();
                  }}
                >
                  <I.trash size={18} />
                </button>
              </span>
            </div>
          ))}
          <p className="tiny muted">The newest 10 earlier copies of each file are kept.</p>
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
