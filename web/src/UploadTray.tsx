import { useCallback, useEffect, useRef, useState } from 'react';
import { formatSize } from './api';
import { I } from './Icons';
import { uploadFile, type Conflict } from './upload';
import type { Picked } from './pickFiles';

export interface UploadItem {
  id: number;
  name: string;
  dir: string;
  /** Where inside `dir` the file goes, for files that came from a dropped folder. */
  folder: string;
  file: File;
  conflict: Conflict;
  progress: number;
  status: 'queued' | 'uploading' | 'done' | 'skipped' | 'cancelled' | 'error';
  error?: string;
  /** When the status last changed (added, started, finished, failed, retried). The tray lists the newest first. */
  at: number;
  startedAt?: number;
  savedAs?: string;
  replaced?: boolean;
}

const SETTLED = new Set(['done', 'skipped', 'cancelled']);

export function useUploads(onFinished: (dir: string) => void) {
  const [items, setItems] = useState<UploadItem[]>([]);
  const [leaving, setLeaving] = useState(false);
  const nextId = useRef(1);
  const started = useRef(new Set<number>());
  const controllers = useRef(new Map<number, AbortController>());
  const finishedRef = useRef(onFinished);
  finishedRef.current = onFinished;

  const patch = useCallback((id: number, change: Partial<UploadItem>) => {
    setItems((list) => list.map((i) => (i.id === id ? { ...i, ...change, ...(change.status && change.status !== i.status ? { at: Date.now() } : {}) } : i)));
  }, []);

  const add = useCallback((files: Picked[], dir: string, conflict: Conflict = 'rename') => {
    const added: UploadItem[] = files.map(({ file, folder }) => ({
      id: nextId.current++,
      name: folder ? `${folder}/${file.name}` : file.name,
      dir,
      folder,
      file,
      conflict,
      progress: 0,
      status: 'queued',
      at: Date.now(),
    }));
    setItems((list) => [...list, ...added]);
  }, []);

  useEffect(() => {
    if (items.some((i) => i.status === 'uploading')) return;
    const next = items.find((i) => i.status === 'queued' && !started.current.has(i.id));
    if (!next) return;
    started.current.add(next.id);
    const ctrl = new AbortController();
    controllers.current.set(next.id, ctrl);
    patch(next.id, { status: 'uploading', startedAt: Date.now() });
    uploadFile(next.file, next.dir, (p) => patch(next.id, { progress: p }), ctrl.signal, next.conflict, next.folder)
      .then((r) => {
        patch(next.id, { status: r.skipped ? 'skipped' : 'done', progress: 1, savedAs: r.name, replaced: r.replaced });
        finishedRef.current(next.dir);
      })
      .catch((err: Error) => {
        if (err.name === 'AbortError') patch(next.id, { status: 'cancelled' });
        else patch(next.id, { status: 'error', error: err.message });
      })
      .finally(() => controllers.current.delete(next.id));
  }, [items, patch]);

  const cancel = useCallback(
    (id: number) => {
      const ctrl = controllers.current.get(id);
      if (ctrl) ctrl.abort();
      else patch(id, { status: 'cancelled' });
    },
    [patch],
  );

  const retry = useCallback(
    (id: number) => {
      started.current.delete(id);
      patch(id, { status: 'queued', error: undefined, progress: 0 });
    },
    [patch],
  );

  const clear = useCallback(() => setItems((l) => l.filter((i) => !SETTLED.has(i.status))), []);
  const dismissAll = useCallback(() => setItems((l) => l.filter((i) => i.status === 'queued' || i.status === 'uploading')), []);
  const remove = useCallback((id: number) => setItems((l) => l.filter((i) => i.id !== id)), []);

  const busy = items.some((i) => i.status === 'queued' || i.status === 'uploading');
  const allDone = items.length > 0 && items.every((i) => SETTLED.has(i.status));

  // A few seconds after the last file lands, fade the card out. Errors keep it open so they can be read.
  useEffect(() => {
    if (!allDone) {
      setLeaving(false);
      return;
    }
    const fade = window.setTimeout(() => setLeaving(true), 3000);
    const gone = window.setTimeout(() => {
      setItems([]);
      setLeaving(false);
    }, 3600);
    return () => {
      window.clearTimeout(fade);
      window.clearTimeout(gone);
    };
  }, [allDone]);

  useEffect(() => {
    if (!busy) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [busy]);

  return { items, add, cancel, retry, remove, clear, dismissAll, leaving, busy };
}

function timeLeft(item: UploadItem): string {
  if (!item.startedAt || item.progress <= 0.02) return '';
  const elapsed = (Date.now() - item.startedAt) / 1000;
  const speed = (item.progress * item.file.size) / Math.max(elapsed, 0.5);
  if (speed <= 0) return '';
  const left = ((1 - item.progress) * item.file.size) / speed;
  const rate = `${formatSize(speed)}/s`;
  if (left < 3) return rate;
  return left < 90 ? `${rate} · ${Math.round(left)}s left` : `${rate} · ${Math.round(left / 60)} min left`;
}

function stateText(i: UploadItem): string {
  switch (i.status) {
    case 'queued':
      return 'Waiting';
    case 'uploading':
      return `${Math.round(i.progress * 100)}%`;
    case 'done':
      return i.replaced ? 'Replaced' : i.savedAs && i.savedAs !== i.file.name ? `Saved as ${i.savedAs}` : 'Done';
    case 'skipped':
      return 'Skipped (already there)';
    case 'cancelled':
      return 'Cancelled';
    default:
      return i.error ?? 'Failed';
  }
}

/** Newest activity first; files added together keep the latest-added on top. */
export function newestFirst(items: UploadItem[]): UploadItem[] {
  return [...items].sort((a, b) => b.at - a.at || b.id - a.id);
}

export function UploadTray({ uploads }: { uploads: ReturnType<typeof useUploads> }) {
  const { items, leaving, cancel, retry, remove, clear, dismissAll, busy } = uploads;
  if (items.length === 0) return null;
  const finished = items.filter((i) => i.status !== 'queued' && i.status !== 'uploading').length;
  const speed = items.filter((i) => i.status === 'uploading').map(timeLeft)[0];
  const hasError = items.some((i) => i.status === 'error');
  return (
    <div className={`tray${leaving ? ' leaving' : ''}`} role="status" aria-live="polite">
      <div className="tray-head">
        <strong>
          {finished}/{items.length} {busy ? 'uploaded' : 'finished'}
        </strong>
        {speed && <span className="muted tiny">{speed}</span>}
        {!busy && (
          <span className="tray-actions">
            {hasError && finished > items.filter((i) => i.status === 'error').length && (
              <button className="ghost small" onClick={clear}>
                Clear finished
              </button>
            )}
            <button className="ghost small" onClick={dismissAll}>
              {hasError ? 'Close' : 'Dismiss'}
            </button>
          </span>
        )}
      </div>
      <div className="tray-list">
        {newestFirst(items).map((i) => (
          <div className={`up ${i.status}`} key={i.id}>
            <div className="up-top">
              <span className="up-name" title={i.name}>
                {i.name}
              </span>
              <span className="up-state">{stateText(i)}</span>
              {(i.status === 'queued' || i.status === 'uploading') && (
                <button className="icon-btn tiny-btn" aria-label={`Cancel ${i.name}`} title="Cancel" onClick={() => cancel(i.id)}>
                  <I.close size={14} />
                </button>
              )}
              {(i.status === 'error' || i.status === 'cancelled') && (
                <>
                  <button className="icon-btn tiny-btn" aria-label={`Try ${i.name} again`} title="Try again" onClick={() => retry(i.id)}>
                    <I.restore size={14} />
                  </button>
                  <button className="icon-btn tiny-btn" aria-label={`Remove ${i.name} from this list`} title="Remove" onClick={() => remove(i.id)}>
                    <I.close size={14} />
                  </button>
                </>
              )}
            </div>
            <div className="bar">
              <i style={{ width: `${i.progress * 100}%` }} />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
