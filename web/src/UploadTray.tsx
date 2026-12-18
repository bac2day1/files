import { useCallback, useEffect, useRef, useState } from 'react';
import { formatSize } from './api';
import { I } from './Icons';
import { uploadBatch, uploadFile, type Conflict, type MergeOptions } from './upload';
import type { Picked } from './pickFiles';

export interface UploadItem {
  id: number;
  name: string;
  dir: string;
  /** Where inside `dir` the file goes, for files that came from a dropped folder. */
  folder: string;
  file: File;
  conflict: Conflict;
  /** Files of one big drop that travel together and show as one row. Only small files get one. */
  group?: number;
  progress: number;
  status: 'queued' | 'uploading' | 'done' | 'skipped' | 'cancelled' | 'error';
  error?: string;
  /** When the status last changed (added, started, finished, failed, retried). The tray lists the newest first. */
  at: number;
  startedAt?: number;
  savedAs?: string;
  replaced?: boolean;
  /** Set when this photo matches one already in the folder, and what to do with it. */
  mergeInto?: string;
  inherit?: boolean;
  merged?: boolean;
  inherited?: boolean;
}

const SETTLED = new Set(['done', 'skipped', 'cancelled']);
/** How many files upload at the same time. */
export const MAX_PARALLEL = 4;
/** A drop of at least this many files gets its small files bundled. */
export const BUNDLE_AT = 20;
/** Files up to this size can be bundled; anything bigger uploads on its own. */
export const SMALL_FILE = 2 * 1024 * 1024;
/** Files up to this size go up in a single request, so a photo costs one round trip instead of three. Bigger ones are sent in resumable pieces. */
export const DIRECT_FILE = 12 * 1024 * 1024;
/** How many finished rows the card shows before folding the rest into "show more". */
export const FINISHED_SHOWN = 6;
const BATCH_BYTES = 24 * 1024 * 1024;
const BATCH_FILES = 200;

/** Progress events can fire dozens of times a second; the card only needs repainting a few times a second. */
function throttle<A extends unknown[]>(fn: (...args: A) => void, ms = 120) {
  let last = 0;
  return (...args: A) => {
    const now = Date.now();
    if (now - last < ms) return;
    last = now;
    fn(...args);
  };
}

export function useUploads(onFinished: (dir: string) => void) {
  const [items, setItems] = useState<UploadItem[]>([]);
  const [leaving, setLeaving] = useState(false);
  const [kick, setKick] = useState(0);
  const slots = useRef(0);
  const nextGroup = useRef(1);
  const nextId = useRef(1);
  const started = useRef(new Set<number>());
  const controllers = useRef(new Map<number, AbortController>());
  const finishedRef = useRef(onFinished);
  finishedRef.current = onFinished;

  // Many files land close together, so the list refreshes right away for the first and then at most about once a second.
  const dirty = useRef(new Set<string>());
  const cooling = useRef(0);
  const refresh = useCallback((dir: string) => {
    dirty.current.add(dir);
    if (cooling.current) return;
    const flush = () => {
      const dirs = [...dirty.current];
      dirty.current.clear();
      for (const d of dirs) finishedRef.current(d);
      cooling.current = dirs.length ? window.setTimeout(flush, 1000) : 0;
    };
    flush();
  }, []);

  const patchMany = useCallback((changes: Map<number, Partial<UploadItem>>) => {
    const now = Date.now();
    setItems((list) =>
      list.map((i) => {
        const change = changes.get(i.id);
        return change ? { ...i, ...change, ...(change.status && change.status !== i.status ? { at: now } : {}) } : i;
      }),
    );
  }, []);
  const patch = useCallback((id: number, change: Partial<UploadItem>) => patchMany(new Map([[id, change]])), [patchMany]);

  /** Starts a new bundle, so the files of one drop share a single combined row. */
  const newGroup = useCallback(() => nextGroup.current++, []);

  const add = useCallback((files: Picked[], dir: string, conflict: Conflict = 'rename', group?: number, merges?: Map<File, MergeOptions>) => {
    const added: UploadItem[] = files.map(({ file, folder }) => ({
      id: nextId.current++,
      name: folder ? `${folder}/${file.name}` : file.name,
      dir,
      folder,
      file,
      conflict,
      ...merges?.get(file),
      // Only small files are bundled; big ones keep their own row and progress bar.
      group: group !== undefined && file.size <= SMALL_FILE ? group : undefined,
      progress: 0,
      status: 'queued',
      at: Date.now(),
    }));
    setItems((list) => [...list, ...added]);
  }, []);

  const run = useCallback(
    (batch: UploadItem[]) => {
      slots.current++;
      const ctrl = new AbortController();
      const now = Date.now();
      for (const i of batch) {
        started.current.add(i.id);
        controllers.current.set(i.id, ctrl);
      }
      patchMany(new Map(batch.map((i) => [i.id, { status: 'uploading' as const, startedAt: now }])));
      const first = batch[0]!;
      const finish = () => {
        for (const i of batch) controllers.current.delete(i.id);
        slots.current--;
        setKick((k) => k + 1);
      };
      if (first.group === undefined && first.file.size > DIRECT_FILE) {
        const report = throttle((p: number) => patch(first.id, { progress: p }));
        uploadFile(first.file, first.dir, report, ctrl.signal, first.conflict, first.folder, { mergeInto: first.mergeInto, inherit: first.inherit })
          .then((r) => {
            patch(first.id, { status: r.skipped ? 'skipped' : 'done', progress: 1, savedAs: r.name, replaced: r.replaced, merged: r.merged, inherited: r.inherited });
            refresh(first.dir);
          })
          .catch((err: Error) => {
            if (err.name === 'AbortError') patch(first.id, { status: 'cancelled' });
            else patch(first.id, { status: 'error', error: err.message });
          })
          .finally(finish);
        return;
      }
      // Bundled small files and single mid-size files both travel this way: one request, with a result per file.
      const report = throttle((loaded: number, starts: number[]) =>
        patchMany(new Map(batch.map((i, k) => [i.id, { progress: i.file.size ? Math.min(1, Math.max(0, (loaded - starts[k]!) / i.file.size)) : 0 }]))),
      );
      uploadBatch(
        batch.map((i) => ({ file: i.file, folder: i.folder, conflict: i.conflict, mergeInto: i.mergeInto, inherit: i.inherit })),
        first.dir,
        report,
        ctrl.signal,
      )
        .then((results) => {
          patchMany(
            new Map<number, Partial<UploadItem>>(
              batch.map((i, k): [number, Partial<UploadItem>] => {
                const r = results[k]!;
                if ('error' in r) return [i.id, { status: 'error' as const, error: r.error }];
                return [i.id, { status: r.skipped ? ('skipped' as const) : ('done' as const), progress: 1, savedAs: r.name, replaced: r.replaced, merged: r.merged, inherited: r.inherited }];
              }),
            ),
          );
          refresh(first.dir);
        })
        .catch((err: Error) => {
          const change = err.name === 'AbortError' ? { status: 'cancelled' as const } : { status: 'error' as const, error: err.message };
          patchMany(new Map(batch.map((i) => [i.id, change])));
        })
        .finally(finish);
    },
    [patch, patchMany, refresh],
  );

  // Several uploads at once make a long list fast, but a browser only keeps about six connections open to one address, and the live-update
  // stream already holds one. Four at a time plus the page's own requests fit without anything waiting on anything else.
  // Small files from one drop travel together, many per request, since for tiny files the round trips cost more than the bytes.
  useEffect(() => {
    if (slots.current >= MAX_PARALLEL) return;
    const queued = items.filter((i) => i.status === 'queued' && !started.current.has(i.id));
    while (slots.current < MAX_PARALLEL && queued.length > 0) {
      const first = queued.shift()!;
      const batch = [first];
      if (first.group !== undefined) {
        let bytes = first.file.size;
        for (let k = 0; k < queued.length && batch.length < BATCH_FILES; ) {
          const c = queued[k]!;
          if (c.group === first.group && c.dir === first.dir && bytes + c.file.size <= BATCH_BYTES) {
            batch.push(c);
            bytes += c.file.size;
            queued.splice(k, 1);
          } else k++;
        }
      }
      run(batch);
    }
  }, [items, run, kick]);

  const cancelMany = useCallback(
    (ids: number[]) => {
      const queued = new Map<number, Partial<UploadItem>>();
      for (const id of ids) {
        const ctrl = controllers.current.get(id);
        if (ctrl) ctrl.abort();
        else queued.set(id, { status: 'cancelled' });
      }
      if (queued.size) patchMany(queued);
    },
    [patchMany],
  );

  const retryMany = useCallback(
    (ids: number[]) => {
      for (const id of ids) started.current.delete(id);
      patchMany(new Map(ids.map((id) => [id, { status: 'queued' as const, error: undefined, progress: 0 }])));
    },
    [patchMany],
  );

  const clear = useCallback(() => setItems((l) => l.filter((i) => !SETTLED.has(i.status))), []);
  const dismissAll = useCallback(() => setItems((l) => l.filter((i) => i.status === 'queued' || i.status === 'uploading')), []);
  const removeMany = useCallback((ids: number[]) => setItems((l) => l.filter((i) => !ids.includes(i.id))), []);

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

  return { items, add, newGroup, cancelMany, retryMany, removeMany, clear, dismissAll, leaving, busy };
}

export type ItemRow =
  | { kind: 'single'; key: string; at: number; id: number; item: UploadItem }
  | { kind: 'group'; key: string; at: number; id: number; items: UploadItem[]; failed: boolean };

export type TrayRow = ItemRow | { kind: 'waiting'; key: string; ids: number[] } | { kind: 'more'; key: string; count: number };

const itemsOf = (row: ItemRow) => (row.kind === 'single' ? [row.item] : row.items);

/**
 * What the card shows, top to bottom: files uploading now (in the order they started, so rows never swap places), then failures,
 * then one line for everything still waiting, then finished files with the newest first. Only the first `finishedLimit` finished
 * rows are listed; the rest fold into one "more" line. A bundled drop is one row, and its failures split off grouped by reason.
 */
export function buildRows(items: UploadItem[], finishedLimit = Infinity): TrayRow[] {
  const size = new Map<number, number>();
  for (const i of items) if (i.group !== undefined) size.set(i.group, (size.get(i.group) ?? 0) + 1);
  const groups = new Map<string, UploadItem[]>();
  const rows: ItemRow[] = [];
  for (const i of items) {
    if (i.group === undefined || (size.get(i.group) ?? 0) < 2) {
      rows.push({ kind: 'single', key: `i${i.id}`, at: i.at, id: i.id, item: i });
      continue;
    }
    const key = i.status === 'error' ? `e${i.group}:${i.error}` : `g${i.group}`;
    groups.set(key, [...(groups.get(key) ?? []), i]);
  }
  for (const [key, list] of groups) {
    rows.push({ kind: 'group', key, at: Math.max(...list.map((i) => i.at)), id: Math.max(...list.map((i) => i.id)), items: list, failed: key.startsWith('e') });
  }

  const active: ItemRow[] = [];
  const failed: ItemRow[] = [];
  const finished: ItemRow[] = [];
  const waiting: number[] = [];
  for (const row of rows) {
    const list = itemsOf(row);
    if (list.some((i) => i.status === 'uploading')) active.push(row);
    else if (list.every((i) => i.status === 'queued')) waiting.push(...list.map((i) => i.id));
    else if (list.some((i) => i.status === 'queued')) active.push(row);
    else if (row.kind === 'group' ? row.failed : row.item.status === 'error') failed.push(row);
    else finished.push(row);
  }
  const lead = (row: ItemRow) => Math.min(...itemsOf(row).map((i) => i.id));
  active.sort((a, b) => lead(a) - lead(b));
  failed.sort((a, b) => b.at - a.at || b.id - a.id);
  finished.sort((a, b) => b.at - a.at || b.id - a.id);

  const out: TrayRow[] = [...active, ...failed];
  if (waiting.length > 0) out.push({ kind: 'waiting', key: 'waiting', ids: waiting.sort((a, b) => a - b) });
  out.push(...finished.slice(0, finishedLimit));
  const hidden = finished.slice(finishedLimit).reduce((n, row) => n + itemsOf(row).length, 0);
  if (hidden > 0) out.push({ kind: 'more', key: 'more', count: hidden });
  return out;
}

/** How far along the whole list is, weighted by file size; anything settled counts as complete. */
export function overallProgress(items: UploadItem[]): number {
  const settled = (i: UploadItem) => i.status !== 'queued' && i.status !== 'uploading';
  const total = items.reduce((sum, i) => sum + i.file.size, 0);
  if (total === 0) return items.length ? items.filter(settled).length / items.length : 0;
  return items.reduce((sum, i) => sum + (settled(i) ? i.file.size : i.progress * i.file.size), 0) / total;
}

function groupLabel(items: UploadItem[]): string {
  const tops = new Set(items.map((i) => i.name.split('/')[0]));
  const count = `${items.length} files`;
  return tops.size === 1 && items.every((i) => i.folder) ? `“${[...tops][0]}” · ${count}` : count;
}

function GroupRow({ row, uploads }: { row: Extract<TrayRow, { kind: 'group' }>; uploads: ReturnType<typeof useUploads> }) {
  const { items } = row;
  const ids = items.map((i) => i.id);
  const active = items.some((i) => i.status === 'queued' || i.status === 'uploading');
  const settled = items.filter((i) => i.status !== 'queued' && i.status !== 'uploading').length;
  const skipped = items.filter((i) => i.status === 'skipped').length;
  const cancelled = items.filter((i) => i.status === 'cancelled').length;
  const progress = items.reduce((sum, i) => sum + i.progress, 0) / items.length;
  const label = row.failed ? `${items.length} failed` : groupLabel(items);
  let state: string;
  if (row.failed) state = items[0]!.error ?? 'Failed';
  else if (active) state = `${settled}/${items.length} files`;
  else if (cancelled === items.length) state = 'Cancelled';
  else state = ['Done', skipped ? `${skipped} skipped` : '', cancelled ? `${cancelled} cancelled` : ''].filter(Boolean).join(' · ');
  const status = row.failed ? 'error' : active ? 'uploading' : cancelled === items.length ? 'cancelled' : 'done';
  return (
    <div className={`up ${status}`}>
      <div className="up-top">
        <span className="up-name" title={label}>
          {label}
        </span>
        <span className="up-state">{state}</span>
        {active && (
          <button className="icon-btn tiny-btn" aria-label={`Cancel ${label}`} title="Cancel" onClick={() => uploads.cancelMany(ids)}>
            <I.close size={14} />
          </button>
        )}
        {(row.failed || cancelled === items.length) && (
          <>
            <button className="icon-btn tiny-btn" aria-label={`Try ${label} again`} title="Try again" onClick={() => uploads.retryMany(ids)}>
              <I.restore size={14} />
            </button>
            <button className="icon-btn tiny-btn" aria-label={`Remove ${label} from this list`} title="Remove" onClick={() => uploads.removeMany(ids)}>
              <I.close size={14} />
            </button>
          </>
        )}
      </div>
      <div className="bar">
        <i style={{ width: `${progress * 100}%` }} />
      </div>
    </div>
  );
}

/** Combined speed of everything uploading right now, and how long the whole queue should take at that pace. */
function timeLeft(items: UploadItem[]): string {
  const active = items.filter((i) => i.status === 'uploading' && i.startedAt && i.progress > 0.02);
  if (active.length === 0) return '';
  const speed = active.reduce((sum, i) => sum + (i.progress * i.file.size) / Math.max((Date.now() - i.startedAt!) / 1000, 0.5), 0);
  if (speed <= 0) return '';
  const remaining = items.filter((i) => i.status === 'uploading' || i.status === 'queued').reduce((sum, i) => sum + (1 - i.progress) * i.file.size, 0);
  const left = remaining / speed;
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
    case 'done': {
      const details = i.inherit ? (i.inherited ? ' · details copied' : ' · details not copied') : '';
      if (i.merged) return `Merged into ${i.savedAs ?? 'photo'} as newest version${details}`;
      return (i.replaced ? 'Replaced' : i.savedAs && i.savedAs !== i.file.name ? `Saved as ${i.savedAs}` : 'Done') + details;
    }
    case 'skipped':
      return 'Skipped (already there)';
    case 'cancelled':
      return 'Cancelled';
    default:
      return i.error ?? 'Failed';
  }
}

export function UploadTray({ uploads }: { uploads: ReturnType<typeof useUploads> }) {
  const { items, leaving, cancelMany, retryMany, removeMany, clear, dismissAll, busy } = uploads;
  const [showAll, setShowAll] = useState(false);
  useEffect(() => {
    if (items.length === 0) setShowAll(false);
  }, [items.length]);
  if (items.length === 0) return null;
  const finished = items.filter((i) => i.status !== 'queued' && i.status !== 'uploading').length;
  const speed = timeLeft(items);
  const hasError = items.some((i) => i.status === 'error');
  const folded = buildRows(items, FINISHED_SHOWN);
  const canFold = folded.some((r) => r.kind === 'more');
  const rows = showAll && canFold ? buildRows(items) : folded;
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
      {items.length > 1 && (
        <div className="bar tray-total" aria-hidden="true">
          <i style={{ width: `${overallProgress(items) * 100}%` }} />
        </div>
      )}
      <div className="tray-list">
        {rows.map((row) => {
          if (row.kind === 'group') return <GroupRow key={row.key} row={row} uploads={uploads} />;
          if (row.kind === 'waiting') {
            return (
              <div className="up waiting" key={row.key}>
                <div className="up-top">
                  <span className="up-name">{row.ids.length} waiting</span>
                  <button className="icon-btn tiny-btn" aria-label={`Cancel ${row.ids.length} waiting files`} title="Cancel the waiting files" onClick={() => cancelMany(row.ids)}>
                    <I.close size={14} />
                  </button>
                </div>
              </div>
            );
          }
          if (row.kind === 'more') {
            return (
              <button className="ghost small tray-more" key={row.key} onClick={() => setShowAll(true)}>
                Show {row.count} more finished
              </button>
            );
          }
          const i = row.item;
          return (
            <div className={`up ${i.status}`} key={row.key}>
              <div className="up-top">
                <span className="up-name" title={i.name}>
                  {i.name}
                </span>
                <span className="up-state">{stateText(i)}</span>
                {(i.status === 'queued' || i.status === 'uploading') && (
                  <button className="icon-btn tiny-btn" aria-label={`Cancel ${i.name}`} title="Cancel" onClick={() => cancelMany([i.id])}>
                    <I.close size={14} />
                  </button>
                )}
                {(i.status === 'error' || i.status === 'cancelled') && (
                  <>
                    <button className="icon-btn tiny-btn" aria-label={`Try ${i.name} again`} title="Try again" onClick={() => retryMany([i.id])}>
                      <I.restore size={14} />
                    </button>
                    <button className="icon-btn tiny-btn" aria-label={`Remove ${i.name} from this list`} title="Remove" onClick={() => removeMany([i.id])}>
                      <I.close size={14} />
                    </button>
                  </>
                )}
              </div>
              <div className="bar">
                <i style={{ width: `${i.progress * 100}%` }} />
              </div>
            </div>
          );
        })}
        {showAll && canFold && (
          <button className="ghost small tray-more" onClick={() => setShowAll(false)}>
            Show fewer
          </button>
        )}
      </div>
    </div>
  );
}
