import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ApiError, api, formatSize, formatWhen, type Entry, type Listing } from './api';
import { PassModal, ShareModal, Modal } from './Modals';
import { uploadFile } from './upload';

interface UploadItem {
  id: number;
  name: string;
  dir: string;
  file: File;
  progress: number;
  status: 'queued' | 'uploading' | 'done' | 'error';
  error?: string;
}

const readHash = () => {
  const raw = decodeURIComponent(window.location.hash.replace(/^#\/?/, ''));
  return raw.split('/').filter(Boolean).join('/');
};

const join = (a: string, b: string) => (a ? `${a}/${b}` : b);

function iconFor(e: Entry): string {
  if (e.type === 'dir') return '📁';
  const ext = e.name.split('.').pop()?.toLowerCase() ?? '';
  if (['mp4', 'webm'].includes(ext)) return '🎬';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg', 'ico'].includes(ext)) return '🖼️';
  if (['html', 'htm'].includes(ext)) return '🌐';
  return '📄';
}

type Dialog =
  | { kind: 'share'; entry: Entry }
  | { kind: 'pass'; entry: Entry }
  | { kind: 'folder' }
  | { kind: 'delete'; entry: Entry }
  | null;

export function FilesView({ onExpired }: { onExpired: () => void }) {
  const [path, setPath] = useState(readHash);
  const [listing, setListing] = useState<Listing | null>(null);
  const [error, setError] = useState('');
  const [dialog, setDialog] = useState<Dialog>(null);
  const [items, setItems] = useState<UploadItem[]>([]);
  const [dragging, setDragging] = useState(false);
  const pathRef = useRef(path);
  const nextId = useRef(1);
  const started = useRef(new Set<number>());
  const fileInput = useRef<HTMLInputElement>(null);
  pathRef.current = path;

  const load = useCallback(async () => {
    try {
      setListing(await api<Listing>('GET', `/api/files?path=${encodeURIComponent(pathRef.current)}`));
      setError('');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return onExpired();
      setError((err as Error).message);
      setListing(null);
    }
  }, [onExpired]);

  useEffect(() => {
    const onHash = () => setPath(readHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    void load();
  }, [path, load]);

  const go = (p: string) => {
    window.location.hash = '/' + p.split('/').map(encodeURIComponent).join('/');
  };

  const patch = (id: number, change: Partial<UploadItem>) =>
    setItems((list) => list.map((i) => (i.id === id ? { ...i, ...change } : i)));

  const addFiles = useCallback(
    (files: FileList | File[]) => {
      const dir = pathRef.current;
      const added: UploadItem[] = Array.from(files).map((file) => ({
        id: nextId.current++,
        name: file.name,
        dir,
        file,
        progress: 0,
        status: 'queued',
      }));
      setItems((list) => [...list, ...added]);
    },
    [],
  );

  useEffect(() => {
    if (items.some((i) => i.status === 'uploading')) return;
    const next = items.find((i) => i.status === 'queued' && !started.current.has(i.id));
    if (!next) return;
    started.current.add(next.id);
    patch(next.id, { status: 'uploading' });
    uploadFile(next.file, next.dir, (p) => patch(next.id, { progress: p }), new AbortController().signal)
      .then(() => {
        patch(next.id, { status: 'done', progress: 1 });
        if (next.dir === pathRef.current) void load();
      })
      .catch((err: Error) => patch(next.id, { status: 'error', error: err.message }));
  }, [items, load]);

  useEffect(() => {
    let depth = 0;
    const hasFiles = (e: DragEvent) => e.dataTransfer?.types.includes('Files');
    const enter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth++;
      setDragging(true);
    };
    const leave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) setDragging(false);
    };
    const over = (e: DragEvent) => hasFiles(e) && e.preventDefault();
    const drop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      setDragging(false);
      if (e.dataTransfer?.files.length) addFiles(e.dataTransfer.files);
    };
    window.addEventListener('dragenter', enter);
    window.addEventListener('dragleave', leave);
    window.addEventListener('dragover', over);
    window.addEventListener('drop', drop);
    return () => {
      window.removeEventListener('dragenter', enter);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('dragover', over);
      window.removeEventListener('drop', drop);
    };
  }, [addFiles]);

  const preview = async (entry: Entry) => {
    const win = window.open('about:blank', '_blank');
    try {
      const res = await api<{ url: string }>('POST', '/api/shares', {
        path: join(path, entry.name),
        expiresInSeconds: 600,
        label: '__preview',
      });
      if (win) win.location.href = res.url;
    } catch (err) {
      win?.close();
      setError((err as Error).message);
    }
  };

  const crumbs = path.split('/').filter(Boolean);
  const finished = items.filter((i) => i.status === 'done' || i.status === 'error').length;

  return (
    <>
      <div className="toolbar">
        <div className="crumbs">
          <button className="crumb" onClick={() => go('')}>
            Home
          </button>
          {crumbs.map((c, i) => (
            <span key={i}>
              <span className="sep">/</span>
              <button className="crumb" onClick={() => go(crumbs.slice(0, i + 1).join('/'))}>
                {c}
              </button>
            </span>
          ))}
        </div>
        <div className="actions">
          <button className="ghost" onClick={() => setDialog({ kind: 'folder' })}>
            New folder
          </button>
          <button className="primary" onClick={() => fileInput.current?.click()}>
            Upload files
          </button>
          <input
            ref={fileInput}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              if (e.target.files) addFiles(e.target.files);
              e.target.value = '';
            }}
          />
        </div>
      </div>

      {error && <div className="error banner">{error}</div>}

      <div className="panel list">
        {listing && listing.entries.length === 0 && (
          <div className="empty">
            <div className="big-icon">⬆️</div>
            <strong>Drop files anywhere on this page</strong>
            <span className="muted">Text, images, MP4 videos, HTML pages, PDFs</span>
          </div>
        )}
        {listing?.entries.map((e) => (
          <div className="item" key={e.name}>
            <span className="icon">{iconFor(e)}</span>
            {e.type === 'dir' ? (
              <button className="name link" onClick={() => go(join(path, e.name))}>
                {e.name}
              </button>
            ) : (
              <span className="name">{e.name}</span>
            )}
            <span className="muted meta">{e.type === 'dir' ? '' : formatSize(e.size)}</span>
            <span className="muted meta when">{formatWhen(e.mtime)}</span>
            <span className="row-actions">
              {e.type === 'file' && (
                <IconBtn label="Preview" onClick={() => void preview(e)}>
                  👁
                </IconBtn>
              )}
              <IconBtn label="Share link" onClick={() => setDialog({ kind: 'share', entry: e })}>
                🔗
              </IconBtn>
              {e.type === 'dir' && (
                <IconBtn label="Upload pass" onClick={() => setDialog({ kind: 'pass', entry: e })}>
                  📥
                </IconBtn>
              )}
              <IconBtn label="Delete" onClick={() => setDialog({ kind: 'delete', entry: e })}>
                🗑
              </IconBtn>
            </span>
          </div>
        ))}
      </div>
      {listing && <div className="tiny muted foot">{formatSize(listing.freeBytes)} free on the server</div>}

      {dragging && (
        <div className="dropzone">
          <div>
            <div className="big-icon">⬆️</div>
            Drop to upload to <strong>{path || 'Home'}</strong>
          </div>
        </div>
      )}

      {items.length > 0 && (
        <div className="tray">
          <div className="tray-head">
            <strong>
              {finished}/{items.length} uploaded
            </strong>
            {finished === items.length && (
              <button className="ghost small" onClick={() => setItems([])}>
                Dismiss
              </button>
            )}
          </div>
          {items.map((i) => (
            <div className={`up ${i.status}`} key={i.id}>
              <div className="up-top">
                <span className="up-name">{i.name}</span>
                <span className="up-state">
                  {i.status === 'error' ? i.error : i.status === 'done' ? 'Done' : i.status === 'queued' ? 'Waiting' : `${Math.round(i.progress * 100)}%`}
                </span>
              </div>
              <div className="bar">
                <i style={{ width: `${i.progress * 100}%` }} />
              </div>
            </div>
          ))}
        </div>
      )}

      {dialog?.kind === 'share' && (
        <ShareModal path={join(path, dialog.entry.name)} isFolder={dialog.entry.type === 'dir'} onClose={() => setDialog(null)} />
      )}
      {dialog?.kind === 'pass' && <PassModal path={join(path, dialog.entry.name)} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'folder' && (
        <FolderModal
          onClose={() => setDialog(null)}
          onCreate={async (name) => {
            await api('POST', '/api/folders', { path, name });
            setDialog(null);
            await load();
          }}
        />
      )}
      {dialog?.kind === 'delete' && (
        <Modal title={`Delete “${dialog.entry.name}”?`} onClose={() => setDialog(null)}>
          <p className="muted">
            {dialog.entry.type === 'dir' ? 'The folder and everything in it will be permanently removed.' : 'This file will be permanently removed.'} Links
            pointing to it stop working.
          </p>
          <div className="modal-actions">
            <button className="ghost" onClick={() => setDialog(null)}>
              Cancel
            </button>
            <button
              className="danger"
              onClick={async () => {
                const target = join(path, dialog.entry.name);
                setDialog(null);
                try {
                  await api('DELETE', `/api/files?path=${encodeURIComponent(target)}`);
                } catch (err) {
                  setError((err as Error).message);
                }
                await load();
              }}
            >
              Delete
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}

function IconBtn({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button className="icon-btn" title={label} aria-label={label} onClick={onClick}>
      {children}
    </button>
  );
}

function FolderModal({ onClose, onCreate }: { onClose: () => void; onCreate: (name: string) => Promise<void> }) {
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  return (
    <Modal title="New folder" onClose={onClose}>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          try {
            await onCreate(name);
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
