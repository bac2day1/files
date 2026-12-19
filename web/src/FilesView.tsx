import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent as ReactDragEvent, type MouseEvent as ReactMouseEvent } from 'react';
import { ApiError, DRAG_TYPE, api, baseOf, formatAgo, formatSize, formatWhen, join, parentOf, type Entry, type Listing } from './api';
import { downloadFile, downloadZip, openPublic } from './actions';
import { COMPACT, NO_HOVER, useMedia } from './device';
import { ConfirmModal, ConflictModal, DateRenameModal, FolderModal, MergeModal, MoveModal, RenameModal, Toasts, useToasts, type MergeChoice } from './Dialogs';
import { HistoryModal } from './HistoryModal';
import { FavoritesPanel } from './Favorites';
import { FolderTree } from './FolderTree';
import { extOf, isRasterName, isVideoName, pictureTitle, sortEntries, typeOf, type SortDir, type SortKey } from './fileTypes';
import { PictureDownload } from './PictureDownload';
import { FileTile, I, StarFilled } from './Icons';
import { useOnLive } from './live';
import { EntryTile } from './EntryTile';
import { Modal, PassModal, ShareModal, ShareSelectionModal } from './Modals';
import { QuickLook, forgetPeeks, useHoverPeek, type LookItem } from './Peek';
import { StatsModal, compactCount } from './StatsView';
import { BUNDLE_AT, UploadTray, useUploads } from './UploadTray';
import type { Conflict, MergeOptions } from './upload';
import { matchPhotos, type PhotoMatch } from './photoMatch';
import { readDrop, readInput, topOf, type PickResult, type Picked } from './pickFiles';
import { goTo, navigate } from './route';

type Dialog =
  | { kind: 'download'; path: string }
  | { kind: 'share'; path: string; isDir: boolean }
  | { kind: 'pass'; path: string }
  | { kind: 'folder' }
  | { kind: 'rename'; path: string; isDir: boolean }
  | { kind: 'date-rename'; paths: string[] }
  | { kind: 'move'; paths: string[] }
  | { kind: 'versions'; path: string }
  | { kind: 'shared-move'; paths: string[]; dest: string }
  | { kind: 'share-selection'; paths: string[] }
  | { kind: 'delete'; paths: string[]; closeLook?: boolean }
  | { kind: 'help' }
  | { kind: 'stats'; path: string; isDir: boolean }
  | null;

const loadSort = (): { key: SortKey; dir: SortDir } => {
  try {
    const s = JSON.parse(localStorage.getItem('tag-sort') ?? '');
    if (['name', 'type', 'size', 'mtime'].includes(s.key) && ['asc', 'desc'].includes(s.dir)) return s;
  } catch {
    /* default */
  }
  return { key: 'name', dir: 'asc' };
};

const SHORTCUTS: [string, string][] = [
  ['/', 'Search'],
  ['Space', 'Quick Look at the selected (or pointed-at) file'],
  ['Enter', 'Open'],
  ['F', 'Add to or remove from favorites'],
  ['F2', 'Rename one item, or rename selected photos by date'],
  ['Delete', 'Move to Trash (asks first)'],
  ['Ctrl / ⌘ + A', 'Select everything'],
  ['Esc', 'Clear selection or close'],
  ['?', 'Show this list'],
];

export function FilesView({ onExpired, path, view }: { onExpired: () => void; path: string; view?: string }) {
  const [listing, setListing] = useState<Listing | null>(null);
  const [error, setError] = useState('');
  const [dialog, setDialog] = useState<Dialog>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [anchor, setAnchor] = useState<string | null>(null);
  const [sort, setSort] = useState(loadSort);
  const [pageDrag, setPageDrag] = useState(false);
  const [treeVersion, setTreeVersion] = useState(0);
  const [look, setLook] = useState<{ items: LookItem[]; index: number; enhance?: boolean; together?: boolean } | null>(null);
  const [closeAsk, setCloseAsk] = useState(0);
  const dropView = useRef<string | null>(null);
  const [menu, setMenu] = useState<{ entry: Entry; x: number; y: number; ctx?: boolean; names?: string[] } | null>(null);
  const [sideOpen, setSideOpen] = useState(false);
  const [dropOn, setDropOn] = useState<string | null>(null);
  const [conflict, setConflict] = useState<{ files: Picked[]; names: string[]; total: number; dir: string; emptyFolders: string[]; hasFolders: boolean } | null>(null);
  const [merging, setMerging] = useState<{ picked: Picked[]; matches: PhotoMatch[]; dir: string; emptyFolders: string[]; hasFolders: boolean } | null>(null);
  const pathRef = useRef(path);
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const toasts = useToasts();
  const peek = useHoverPeek();
  const touch = useMedia(NO_HOVER);
  const compact = useMedia(COMPACT);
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

  const changed = useCallback(() => {
    forgetPeeks();
    setTreeVersion((v) => v + 1);
    void load();
  }, [load]);

  // Something changed elsewhere (another tab, a visitor's upload, a file dropped into the folder on disk).
  useOnLive(changed);

  // Anything that vanished is no longer picked.
  useEffect(() => {
    if (!listing) return;
    const names = new Set(listing.entries.map((e) => e.name));
    setSelected((s) => (s.size === 0 || [...s].every((n) => names.has(n)) ? s : new Set([...s].filter((n) => names.has(n)))));
  }, [listing]);

  const uploads = useUploads(
    useCallback(
      (dir: string) => {
        forgetPeeks();
        setTreeVersion((v) => v + 1);
        if (dir === pathRef.current) void load();
      },
      [load],
    ),
  );

  const cancelPeek = peek.cancel;
  useEffect(() => {
    cancelPeek();
    setSelected(new Set());
    setAnchor(null);
    setSideOpen(false);
    void load();
  }, [path, load, cancelPeek]);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    window.addEventListener('mousedown', close);
    // Phone browsers resize and scroll as their toolbars slide away; the action sheet should stay put.
    if (!compact) {
      window.addEventListener('scroll', close, true);
      window.addEventListener('resize', close);
    }
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [menu, compact]);

  const entries = useMemo(() => sortEntries(listing?.entries ?? [], sort.key, sort.dir), [listing, sort]);
  const entryOf = (name: string) => listing?.entries.find((e) => e.name === name);

  const setSortKey = (key: SortKey, keepDir = false) => {
    const next = { key, dir: !keepDir && sort.key === key && sort.dir === 'asc' ? ('desc' as const) : keepDir ? sort.dir : ('asc' as const) };
    setSort(next);
    localStorage.setItem('tag-sort', JSON.stringify(next));
  };
  const setSortDir = (dir: SortDir) => {
    const next = { key: sort.key, dir };
    setSort(next);
    localStorage.setItem('tag-sort', JSON.stringify(next));
  };

  const fail = (err: unknown) => {
    if (err instanceof ApiError && err.status === 401) return onExpired();
    toasts.push((err as Error).message, { tone: 'error' });
  };

  // Empty folders in a dropped folder are made up front; ones that already exist are fine.
  const makeFolders = useCallback(async (dir: string, folders: string[]) => {
    for (const rel of [...folders].sort()) {
      const parts = rel.split('/');
      for (let i = 0; i < parts.length; i++) {
        await api('POST', '/api/folders', { path: [dir, ...parts.slice(0, i)].filter(Boolean).join('/'), name: parts[i] }).catch(() => {});
      }
    }
  }, []);

  // Uploads: ask first if a file or folder with that name is already in the folder.
  const proceed = useCallback(
    (picked: Picked[], dir: string, emptyFolders: string[], hasFolders: boolean) => {
      if (picked.length === 0 && emptyFolders.length === 0) return;
      const existing = dir === pathRef.current ? new Set((listing?.entries ?? []).map((e) => e.name.toLowerCase())) : new Set<string>();
      const tops = [...new Set(picked.map(topOf))];
      const names = tops.filter((n) => existing.has(n.toLowerCase()));
      if (names.length > 0) setConflict({ files: picked, names, total: tops.length, dir, emptyFolders, hasFolders });
      else {
        uploads.add(picked, dir, 'rename', picked.length >= BUNDLE_AT ? uploads.newGroup() : undefined);
        void makeFolders(dir, emptyFolders).then(changed);
      }
    },
    [listing, uploads, makeFolders, changed],
  );

  const startUpload = useCallback(
    (found: PickResult, dir = pathRef.current) => {
      const allowed = new Set(listing?.allowed ?? []);
      // Inside a dropped folder, types that can never be uploaded are left out instead of filling the list with errors.
      const picked = found.picked.filter((p) => !p.folder || allowed.size === 0 || allowed.has(extOf(p.file.name)));
      const skipped = found.picked.length - picked.length + found.hidden;
      if (skipped > 0) toasts.push(`${skipped} file${skipped === 1 ? '' : 's'} in the folder left out (hidden or not an allowed type)`);
      if (picked.length === 0 && found.emptyFolders.length === 0) return;
      const hasFolders = picked.some((p) => p.folder) || found.emptyFolders.length > 0;
      // Photos with the same name as one already here (even as another file type) can be merged in as its newest version.
      const matches = dir === pathRef.current ? matchPhotos(picked, listing?.entries ?? []) : [];
      if (matches.length > 0) setMerging({ picked, matches, dir, emptyFolders: found.emptyFolders, hasFolders });
      else proceed(picked, dir, found.emptyFolders, hasFolders);
    },
    [listing, toasts, proceed],
  );

  const chooseMerge = (choice: MergeChoice | 'skip') => {
    if (!merging) return;
    const { picked, matches, dir, emptyFolders, hasFolders } = merging;
    setMerging(null);
    const matched = new Set(matches.map((m) => m.upload));
    if (choice !== 'skip') {
      const merges = new Map<File, MergeOptions>();
      for (const m of matches) if (choice.merge || choice.inherit) merges.set(m.upload.file, { mergeInto: m.existing, inherit: choice.inherit });
      uploads.add(matches.map((m) => m.upload), dir, choice.merge ? 'merge' : 'rename', matches.length >= BUNDLE_AT ? uploads.newGroup() : undefined, merges);
    }
    proceed(picked.filter((p) => !matched.has(p)), dir, emptyFolders, hasFolders);
  };

  const chooseConflict = (c: Conflict) => {
    if (!conflict) return;
    const clash = new Set(conflict.names);
    const fresh = conflict.files.filter((f) => !clash.has(topOf(f)));
    const clashing = conflict.files.filter((f) => clash.has(topOf(f)));
    const group = conflict.files.length >= BUNDLE_AT ? uploads.newGroup() : undefined;
    if (fresh.length) uploads.add(fresh, conflict.dir, 'rename', group);
    if (clashing.length) uploads.add(clashing, conflict.dir, c, group);
    void makeFolders(conflict.dir, conflict.emptyFolders).then(changed);
    setConflict(null);
  };

  const startUploadRef = useRef(startUpload);
  startUploadRef.current = startUpload;
  useEffect(() => {
    let depth = 0;
    const hasFiles = (e: DragEvent) => e.dataTransfer?.types.includes('Files');
    const enter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth++;
      setPageDrag(true);
    };
    const leave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) setPageDrag(false);
    };
    const over = (e: DragEvent) => hasFiles(e) && e.preventDefault();
    const drop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      setPageDrag(false);
      if (e.dataTransfer?.files.length) {
        // The folder tree behind a drop can only be read right now, so start reading before anything else happens.
        const dir = pathRef.current;
        void readDrop(e.dataTransfer)
          .then((found) => startUploadRef.current(found, dir))
          .catch(() => toasts.push('That folder could not be read', { tone: 'error' }));
      }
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
  }, []);

  const trash = async (paths: string[]) => {
    if (paths.length === 0) return;
    try {
      const r = await api<{ trashed: string[]; failed: { error: string }[] }>('POST', '/api/delete', { paths });
      setSelected(new Set());
      changed();
      if (r.failed.length) toasts.push(r.failed[0]!.error, { tone: 'error' });
      if (r.trashed.length) {
        const what = paths.length === 1 ? `“${baseOf(paths[0]!)}”` : `${r.trashed.length} items`;
        toasts.push(`${what} moved to Trash`, {
          action: {
            label: 'Undo',
            run: () => {
              void Promise.all(r.trashed.map((id) => api('POST', `/api/trash/${id}/restore`)))
                .then(changed)
                .catch(fail);
            },
          },
        });
      }
    } catch (err) {
      fail(err);
    }
  };

  const askDelete = (paths: string[], closeLook = false) => {
    if (paths.length > 0) setDialog({ kind: 'delete', paths, closeLook });
  };

  const toggleFavorite = async (paths: string[], favorite: boolean) => {
    try {
      await Promise.all(paths.map((p) => api('POST', '/api/favorites', { path: p, favorite })));
      changed();
      const what = paths.length === 1 ? `“${baseOf(paths[0]!)}”` : `${paths.length} items`;
      toasts.push(favorite ? `${what} added to favorites` : `${what} removed from favorites`);
    } catch (err) {
      fail(err);
    }
  };

  const move = async (paths: string[], dest: string, confirmShared = false): Promise<void> => {
    const r = await api<{ moved: string[]; failed: { error: string }[]; needsConfirm: boolean }>('POST', '/api/move', { paths, dest, confirmShared });
    if (r.needsConfirm) {
      setDialog({ kind: 'shared-move', paths, dest });
      return;
    }
    setDialog(null);
    setSelected(new Set());
    changed();
    if (r.failed.length) toasts.push(r.failed[0]!.error, { tone: 'error' });
    else if (r.moved.length) toasts.push(`Moved ${r.moved.length === 1 ? `“${baseOf(r.moved[0]!)}”` : `${r.moved.length} items`} to ${dest ? baseOf(dest) : 'Home'}`);
  };

  const dropMove = (dest: string, paths: string[]) => {
    setDropOn(null);
    const movable = paths.filter((p) => p !== dest && !dest.startsWith(`${p}/`) && parentOf(p) !== dest);
    if (movable.length === 0) return;
    void move(movable, dest).catch(fail);
  };

  const readDrag = (e: ReactDragEvent): string[] | null => {
    if (!e.dataTransfer.types.includes(DRAG_TYPE)) return null;
    try {
      const v = JSON.parse(e.dataTransfer.getData(DRAG_TYPE));
      return Array.isArray(v) ? v.map(String) : null;
    } catch {
      return null;
    }
  };

  const dropProps = (dest: string) => ({
    onDragOver: (e: ReactDragEvent) => {
      if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      setDropOn(dest);
    },
    onDragLeave: () => setDropOn((d) => (d === dest ? null : d)),
    onDrop: (e: ReactDragEvent) => {
      const paths = readDrag(e);
      if (!paths) return;
      e.preventDefault();
      e.stopPropagation();
      dropMove(dest, paths);
    },
  });

  const select = (e: ReactMouseEvent, name: string) => {
    if (e.shiftKey && anchor) {
      const a = entries.findIndex((x) => x.name === anchor);
      const b = entries.findIndex((x) => x.name === name);
      if (a >= 0 && b >= 0) {
        const [lo, hi] = a < b ? [a, b] : [b, a];
        setSelected(new Set(entries.slice(lo, hi + 1).map((x) => x.name)));
        return;
      }
    }
    if (e.ctrlKey || e.metaKey) {
      setSelected((s) => {
        const n = new Set(s);
        if (n.has(name)) n.delete(name);
        else n.add(name);
        return n;
      });
    } else if (selected.has(name) && e.detail < 2) {
      // A plain click on something already picked lets go of it (the second click of a double-click keeps it).
      setSelected((s) => {
        const n = new Set(s);
        n.delete(name);
        return n;
      });
    } else setSelected(new Set([name]));
    setAnchor(name);
  };

  const openContextMenu = (ev: ReactMouseEvent, e: Entry) => {
    if (touch) return;
    ev.preventDefault();
    peek.hide();
    let names = [e.name];
    if (selected.has(e.name)) names = [...selected];
    else {
      setSelected(new Set([e.name]));
      setAnchor(e.name);
    }
    setMenu({ entry: e, x: ev.clientX, y: ev.clientY, ctx: true, names });
  };

  const toggleCheck = (name: string) => {
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(name)) n.delete(name);
      else n.add(name);
      return n;
    });
    setAnchor(name);
  };

  const showLook = (items: LookItem[], index: number, enhance = false, together = false) => {
    setLook({ items, index, enhance, together });
    dropView.current = null;
    const target = items[index]?.path;
    if (!target) return;
    if (view) navigate({ page: 'files', path, view: target }, { replace: true, state: window.history.state });
    else navigate({ page: 'files', path, view: target }, { state: { look: true } });
  };

  /** Closing takes `?view=` off the address. If opening added a history entry, stepping back removes it so Back isn't wasted. */
  const hideLook = () => {
    setLook(null);
    if (!view) return;
    dropView.current = view;
    if ((window.history.state as { look?: boolean } | null)?.look) window.history.back();
    else navigate({ page: 'files', path }, { replace: true });
  };

  /** With several files selected, preview just those; otherwise every file in the folder. */
  const openLook = (name: string) => {
    const together = selected.size > 1 && selected.has(name);
    const files = entries.filter((e) => together ? selected.has(e.name) : e.type === 'file' || e.name === name);
    const items = files.map((e) => ({ path: join(path, e.name), name: e.name, isDir: e.type === 'dir' }));
    showLook(items, Math.max(0, files.findIndex((e) => e.name === name)), false, together);
  };
  const enhance = (paths: string[]) => showLook(paths.map((p) => ({ path: p, name: baseOf(p), isDir: false })), 0, true, paths.length > 1);

  // The address decides what Quick Look shows: open it from a link or a refresh, follow Back/Forward, and close it when the address no longer names a file.
  useEffect(() => {
    if (view === undefined) {
      dropView.current = null;
      if (look) setCloseAsk((n) => n + 1);
      return;
    }
    if (dropView.current === view) return;
    if (look) {
      const i = look.items.findIndex((it) => it.path === view);
      if (i >= 0) {
        if (i !== look.index) setLook({ ...look, index: i });
        return;
      }
    }
    if (!listing || listing.path !== path) return;
    if (parentOf(view) === path) {
      const files = listing.entries.filter((e) => e.type === 'file');
      const i = files.findIndex((e) => e.name === baseOf(view));
      if (i < 0) {
        navigate({ page: 'files', path }, { replace: true });
        return;
      }
      setLook({ items: files.map((e) => ({ path: join(path, e.name), name: e.name, isDir: false })), index: i });
    } else {
      setLook({ items: [{ path: view, name: baseOf(view), isDir: false }], index: 0 });
    }
  }, [view, listing, path, look]);

  const openEntry = (e: Entry) => (e.type === 'dir' ? goTo(join(path, e.name)) : openLook(e.name));

  const share = (e: Entry) => setDialog({ kind: 'share', path: join(path, e.name), isDir: e.type === 'dir' });

  const selectedPaths = [...selected].map((n) => join(path, n));
  const pictures = (names: string[]) => names.filter((n) => entryOf(n)?.type === 'file' && isRasterName(n)).map((n) => join(path, n));
  const selectedPictures = pictures([...selected]);
  const hasVideo = (names: string[]) => names.some((n) => isVideoName(n) && entryOf(n)?.type === 'file');
  const canDateRename = selectedPictures.length > 0 || hasVideo([...selected]);
  const download = (file: string) => isRasterName(file) ? setDialog({ kind: 'download', path: file }) : downloadFile(file);
  const allFav = selectedPaths.length > 0 && [...selected].every((n) => entryOf(n)?.favorite);
  const lastSel = useRef({ count: 0, allFav: false });
  if (selected.size > 0) lastSel.current = { count: selected.size, allFav };

  // Tell the pinned column header how tall the selection bar is, so it sticks just below it.
  const selbarEl = useRef<HTMLDivElement>(null);
  const listEl = useRef<HTMLDivElement>(null);
  const picking = selected.size > 0;
  useEffect(() => {
    const bar = selbarEl.current;
    const list = listEl.current;
    if (!bar || !list) return;
    if (!picking) {
      list.style.removeProperty('--sel-off');
      return;
    }
    const sync = () => list.style.setProperty('--sel-off', `${bar.offsetHeight}px`);
    sync();
    const watch = new ResizeObserver(sync);
    watch.observe(bar);
    return () => watch.disconnect();
  }, [picking]);

  // Shortcuts act on the selection, or on the row under the mouse when nothing is selected.
  const actingTargets = () => {
    if (selected.size > 0) {
      return [...selected].flatMap((n) => {
        const e = entryOf(n);
        return e ? [{ path: join(path, n), name: n, isDir: e.type === 'dir', favorite: !!e.favorite }] : [];
      });
    }
    const h = peek.current();
    if (!h) return [];
    const here = parentOf(h.path) === path;
    const e = here ? entryOf(h.name) : undefined;
    if (here && !e) return [];
    return [{ path: h.path, name: h.name, isDir: h.isDir, favorite: e ? !!e.favorite : !!listing?.favorites.some((f) => f.path === h.path) }];
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      const typing = t instanceof HTMLInputElement ? !['checkbox', 'radio', 'button'].includes(t.type) : /^(TEXTAREA|SELECT)$/.test(t.tagName);
      if (typing || t.isContentEditable || dialog || look || conflict || merging) return;
      if (e.key === ' ' && t instanceof HTMLInputElement) return;
      const targets = actingTargets();
      const one = targets.length === 1 ? targets[0] : undefined;
      const oneEntry = one && parentOf(one.path) === path ? entryOf(one.name) : undefined;
      const onControl = /^(BUTTON|A|SUMMARY)$/.test(t.tagName);
      const plain = !e.ctrlKey && !e.metaKey && !e.altKey;
      if (e.key === 'Escape') {
        setSelected(new Set());
        setMenu(null);
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        setSelected(new Set(entries.map((x) => x.name)));
      } else if (e.key === 'Delete' && targets.length > 0) {
        e.preventDefault();
        askDelete(targets.map((x) => x.path));
      } else if (e.key === 'F2' && one) {
        e.preventDefault();
        setDialog({ kind: 'rename', path: one.path, isDir: one.isDir });
      } else if (e.key === 'F2' && targets.length > 1 && canDateRename) {
        e.preventDefault();
        setDialog({ kind: 'date-rename', paths: selectedPaths });
      } else if (plain && e.key.toLowerCase() === 'f' && targets.length > 0) {
        e.preventDefault();
        void toggleFavorite(
          targets.map((x) => x.path),
          !targets.every((x) => x.favorite),
        );
      } else if (e.key === ' ' && oneEntry && (selected.size > 0 || !onControl)) {
        e.preventDefault();
        openLook(oneEntry.name);
      } else if (e.key === 'Enter' && one && (selected.size > 0 || !onControl)) {
        if (oneEntry) openEntry(oneEntry);
        else if (one.isDir) goTo(one.path);
      } else if (e.key === '?') setDialog({ kind: 'help' });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const crumbs = path.split('/').filter(Boolean);
  const fileCount = (listing?.entries ?? []).filter((e) => e.type !== 'dir').length;
  const arrow = (k: SortKey) => (sort.key === k ? (sort.dir === 'asc' ? <I.up size={14} /> : <I.down size={14} />) : null);
  const ariaSort = (k: SortKey) => (sort.key === k ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none');
  const folderName = path ? baseOf(path) : 'Home';

  const onRowDragStart = (e: ReactDragEvent, name: string) => {
    const paths = selected.has(name) ? selectedPaths : [join(path, name)];
    if (!selected.has(name)) setSelected(new Set([name]));
    e.dataTransfer.setData(DRAG_TYPE, JSON.stringify(paths));
    e.dataTransfer.effectAllowed = 'copyMove';
    // Chromium browsers turn this into a real file when dropped on the desktop or a folder. A folder travels as a zip.
    const only = paths.length === 1 ? entries.find((x) => join(path, x.name) === paths[0]) : undefined;
    if (only) {
      const isDir = only.type === 'dir';
      const url = isDir ? `/api/zip?p=${encodeURIComponent(paths[0]!)}` : `/api/download?path=${encodeURIComponent(paths[0]!)}`;
      const fileName = (isDir ? `${only.name}.zip` : only.name).replace(/[:\\/]/g, '_');
      e.dataTransfer.setData('DownloadURL', `${isDir ? 'application/zip' : 'application/octet-stream'}:${fileName}:${new URL(url, window.location.href).href}`);
    }
    peek.hide();
    const ghost = document.createElement('div');
    ghost.className = 'drag-ghost';
    ghost.textContent = paths.length === 1 ? baseOf(paths[0]!) : `${paths.length} items`;
    document.body.appendChild(ghost);
    e.dataTransfer.setDragImage(ghost, 12, 12);
    window.setTimeout(() => ghost.remove(), 0);
  };

  return (
    <div className="files-layout">
      <aside className={`sidebar${sideOpen ? ' open' : ''}`}>
        <FavoritesPanel
          favorites={listing?.favorites ?? []}
          onOpen={(f) => {
            setSideOpen(false);
            if (f.type === 'dir') goTo(f.path);
            else showLook([{ path: f.path, name: f.name, isDir: false }], 0);
          }}
          onUnstar={(f) => void toggleFavorite([f.path], false)}
          onHover={(e, f) => peek.show(e, f.path, f.name, f.type === 'dir')}
          onLeave={peek.hide}
        />
        <FolderTree current={path} version={treeVersion} onSelect={goTo} onDropPaths={dropMove} />
      </aside>
      {sideOpen && <div className="side-scrim" onClick={() => setSideOpen(false)} />}

      <section className="files-main">
        <div className="toolbar">
          <button className="icon-btn side-toggle" aria-label="Show folders" onClick={() => setSideOpen(true)}>
            <I.menu />
          </button>
          <nav className="crumbs" aria-label="Where you are">
            <button className={`crumb${dropOn === '' ? ' drop' : ''}`} onClick={() => goTo('')} {...dropProps('')}>
              <I.home size={18} /> Home
            </button>
            {crumbs.map((c, i) => {
              const p = crumbs.slice(0, i + 1).join('/');
              return (
                <span key={p}>
                  <span className="sep">
                    <I.chevron size={14} />
                  </span>
                  <button className={`crumb${dropOn === p ? ' drop' : ''}`} onClick={() => goTo(p)} {...dropProps(p)}>
                    {c}
                  </button>
                </span>
              );
            })}
            {listing && listing.path === path && (
              <span className="crumb-count" aria-live="polite">
                ({fileCount} {fileCount === 1 ? 'file' : 'files'})
              </span>
            )}
          </nav>
          <div className="actions">
            {path && (
              <button className="ghost icon-text" aria-label="Share this folder" onClick={() => setDialog({ kind: 'share', path, isDir: true })}>
                <I.link size={20} /> <span className="lbl">Share folder</span>
              </button>
            )}
            <button className="ghost icon-text" aria-label="New folder" onClick={() => setDialog({ kind: 'folder' })}>
              <I.folderPlus size={20} /> New folder
            </button>
            {path && (
              <button className="ghost icon-text" aria-label="Request files: make a link so anyone can upload to this folder" title="Make a link so anyone can upload to this folder" onClick={() => setDialog({ kind: 'pass', path })}>
                <I.folderUp size={20} /> <span className="lbl">Request files</span>
              </button>
            )}
            <button className="ghost icon-text" aria-label="Upload a folder" title="Upload a whole folder, keeping its structure" onClick={() => folderInput.current?.click()}>
              <I.folder size={20} /> <span className="lbl">Upload folder</span>
            </button>
            <button className="primary icon-text" onClick={() => fileInput.current?.click()}>
              <I.upload size={20} /> Upload
            </button>
            <input
              ref={fileInput}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                startUpload(readInput(e.target.files));
                e.target.value = '';
              }}
            />
            <input
              ref={folderInput}
              type="file"
              hidden
              {...{ webkitdirectory: '' }}
              onChange={(e) => {
                startUpload(readInput(e.target.files));
                e.target.value = '';
              }}
            />
          </div>
        </div>

        {error && <div className="error banner">{error}</div>}

        <div ref={selbarEl} className={`selbar${selected.size > 0 ? '' : ' idle'}`} role="toolbar" aria-label="Selected items" inert={selected.size === 0} aria-hidden={selected.size === 0}>
          <strong>{selected.size || lastSel.current.count} selected</strong>
          {selectedPictures.length > 0 && (
            <button className="ghost icon-text" aria-label="Enhance" title="Enhance" onClick={() => enhance(selectedPictures)}>
              <I.magic /> <span className="lbl">Enhance</span>
            </button>
          )}
          {canDateRename && (
            <button className="ghost icon-text" aria-label="Rename by date" title="Rename by date" onClick={() => setDialog({ kind: 'date-rename', paths: selectedPaths })}>
              <I.calendar size={20} /> <span className="lbl">Rename by date</span>
            </button>
          )}
          <button className="ghost icon-text" aria-label="Move" onClick={() => setDialog({ kind: 'move', paths: selectedPaths })}>
            <I.move size={20} /> <span className="lbl">Move</span>
          </button>
          <button className="ghost icon-text" aria-label="Share" onClick={() => setDialog({ kind: 'share-selection', paths: selectedPaths })}>
            <I.link size={20} /> <span className="lbl">Share</span>
          </button>
          {selected.size === 1 && selectedPictures.length === 1 ? (
            <button className="ghost icon-text" aria-label="Download picture" onClick={() => download(selectedPictures[0]!)}>
              <I.download size={20} /> <span className="lbl">Download</span>
            </button>
          ) : (
            <button className="ghost icon-text" aria-label="Download ZIP" onClick={() => downloadZip(selectedPaths)}>
              <I.zip size={20} /> <span className="lbl">Download ZIP</span>
            </button>
          )}
          <button className="ghost icon-text" aria-label="Star or unstar" onClick={() => void toggleFavorite(selectedPaths, !allFav)}>
            <I.star size={20} /> <span className="lbl">{(selected.size ? allFav : lastSel.current.allFav) ? 'Unstar' : 'Star'}</span>
          </button>
          <button className="danger icon-text" aria-label="Delete" onClick={() => askDelete(selectedPaths)}>
            <I.trash size={20} /> <span className="lbl">Delete</span>
          </button>
          <button className="icon-btn" aria-label="Clear selection" onClick={() => setSelected(new Set())}>
            <I.close size={20} />
          </button>
        </div>

        <div ref={listEl} className="panel list files" role="table" aria-label={`Files in ${folderName}`}>
          <div className="row head" role="row">
            <span className="c-check">
              <input
                type="checkbox"
                aria-label="Select all"
                checked={entries.length > 0 && selected.size === entries.length}
                onChange={(e) => setSelected(e.target.checked ? new Set(entries.map((x) => x.name)) : new Set())}
              />
            </span>
            <span className="c-sort">
              <select aria-label="Sort by" value={sort.key} onChange={(e) => setSortKey(e.target.value as SortKey, true)}>
                <option value="name">Name</option>
                <option value="type">Type</option>
                <option value="size">Size</option>
                <option value="mtime">Modified</option>
              </select>
              <button className="icon-btn" aria-label={sort.dir === 'asc' ? 'Ascending, switch to descending' : 'Descending, switch to ascending'} onClick={() => setSortDir(sort.dir === 'asc' ? 'desc' : 'asc')}>
                {sort.dir === 'asc' ? <I.up size={20} /> : <I.down size={20} />}
              </button>
            </span>
            <span className="c-tilehead" />
            {(
              [
                ['name', 'Name', 'c-name'],
                ['type', 'Type', 'c-type'],
                ['size', 'Size', 'c-size'],
                ['mtime', 'Modified', 'c-when'],
              ] as [SortKey, string, string][]
            ).map(([k, label, cls]) => (
              <span key={k} className={cls} role="columnheader" aria-sort={ariaSort(k)}>
                <button className={`sort${sort.key === k ? ' on' : ''}`} onClick={() => setSortKey(k)}>
                  {label} {arrow(k)}
                </button>
              </span>
            ))}
            <span className="c-actions" />
          </div>

          {listing && entries.length === 0 && (
            <div className="empty">
              <I.upload size={36} />
              <strong>{path ? 'This folder is empty' : 'Nothing here yet'}</strong>
              <span className="muted">Drop files anywhere on this page, or press Upload.</span>
            </div>
          )}

          {entries.map((e) => {
            const full = join(path, e.name);
            const isDir = e.type === 'dir';
            const on = selected.has(e.name);
            return (
              <div
                key={e.name}
                role="row"
                aria-selected={on}
                className={`row${on ? ' sel' : ''}${dropOn === full ? ' drop' : ''}`}
                draggable={!touch}
                onDragStart={(ev) => onRowDragStart(ev, e.name)}
                onClick={(ev) => {
                  // On a phone a tap opens the item; once something is picked, taps add or remove from the pick.
                  if (!touch) select(ev, e.name);
                  else if (selected.size > 0) toggleCheck(e.name);
                  else openEntry(e);
                }}
                onDoubleClick={() => !touch && openEntry(e)}
                onContextMenu={(ev) => openContextMenu(ev, e)}
                onMouseEnter={() => peek.track(full, e.name, isDir)}
                onMouseLeave={peek.hide}
                {...(isDir ? dropProps(full) : {})}
              >
                <span className="c-check" onClick={(ev) => ev.stopPropagation()} onDoubleClick={(ev) => ev.stopPropagation()}>
                  <input type="checkbox" aria-label={`Select ${e.name}`} checked={on} onChange={() => toggleCheck(e.name)} />
                </span>
                <span className="tile-hit" onMouseEnter={(ev) => peek.show(ev, full, e.name, isDir)} onMouseLeave={peek.cancel}>
                  <EntryTile path={full} name={e.name} isDir={isDir} mtime={e.mtime} fileSize={e.size} size={44} />
                </span>
                <span className="c-name name">
                  {isDir ? (
                    <button
                      className="link-name"
                      onMouseEnter={(ev) => peek.show(ev, full, e.name, isDir)}
                      onMouseLeave={peek.cancel}
                      onClick={(ev) => {
                        if (touch) return;
                        ev.stopPropagation();
                        goTo(full);
                      }}
                    >
                      {e.name}
                    </button>
                  ) : (
                    <span className="file-name" title={e.name} onMouseEnter={(ev) => peek.show(ev, full, e.name, isDir)} onMouseLeave={peek.cancel}>
                      {pictureTitle(e.name)}
                    </span>
                  )}
                  {e.versions && (
                    <button
                      className="ver-chip"
                      title={`Current version (v${e.versions}). ${e.versions - 1} earlier ${e.versions === 2 ? 'copy is' : 'copies are'} kept. Click to see history.`}
                      aria-label={`Version ${e.versions}, current. Open history of ${e.name}`}
                      onClick={(ev) => {
                        ev.stopPropagation();
                        setDialog({ kind: 'versions', path: full });
                      }}
                      onDoubleClick={(ev) => ev.stopPropagation()}
                    >
                      v{e.versions}
                    </button>
                  )}
                  {e.opens !== undefined && e.opens > 0 && (
                    <button
                      className="views-chip"
                      title={`Opened ${e.opens} ${e.opens === 1 ? 'time' : 'times'} through share links${isDir ? ' (everything inside added up)' : ''}. Click for stats.`}
                      aria-label={`${e.opens} views of ${e.name} through share links. Open stats`}
                      onClick={(ev) => {
                        ev.stopPropagation();
                        setDialog({ kind: 'stats', path: full, isDir });
                      }}
                      onDoubleClick={(ev) => ev.stopPropagation()}
                    >
                      <I.eye size={13} />
                      {compactCount(e.opens)}
                    </button>
                  )}
                  {e.favorite && (
                    <span className="fav-dot" title="Favorite">
                      <StarFilled size={14} />
                    </span>
                  )}
                </span>
                <span className="c-type muted">{typeOf(e.name, isDir).label}</span>
                <span className="c-size muted">{isDir ? '—' : formatSize(e.size)}</span>
                <span className="c-when muted" title={formatWhen(e.mtime)}>
                  {formatAgo(e.mtime)}
                </span>
                <span className="c-meta muted" title={formatWhen(e.mtime)}>
                  {[typeOf(e.name, isDir).label, isDir ? '' : formatSize(e.size), formatAgo(e.mtime)].filter(Boolean).join(' · ')}
                </span>
                <span className="c-actions row-actions" onClick={(ev) => ev.stopPropagation()} onDoubleClick={(ev) => ev.stopPropagation()}>
                  <button className={`act star${e.favorite ? ' on' : ''}`} aria-label={e.favorite ? `Unstar ${e.name}` : `Star ${e.name}`} title={e.favorite ? 'Remove from favorites' : 'Add to favorites'} onClick={() => void toggleFavorite([full], !e.favorite)}>
                    {e.favorite ? <StarFilled size={22} /> : <I.star size={22} />}
                  </button>
                  <button className="act" aria-label={`Quick look at ${e.name}`} title={isDir ? 'Open' : 'Quick Look'} onClick={() => openEntry(e)}>
                    <I.eye size={22} />
                  </button>
                  <button className="act" aria-label={`Share ${e.name}`} title="Share link" onClick={() => share(e)}>
                    <I.link size={22} />
                  </button>
                  <button className="act" aria-label={isDir ? `Download ${e.name} as ZIP` : `Download ${e.name}`} title={isDir ? 'Download as ZIP' : 'Download'} onClick={() => (isDir ? downloadZip([full]) : download(full))}>
                    <I.download size={22} />
                  </button>
                  <button
                    className="act"
                    aria-label={`More for ${e.name}`}
                    aria-haspopup="menu"
                    title="More"
                    onMouseDown={(ev) => ev.stopPropagation()}
                    onClick={(ev) => {
                      const r = (ev.currentTarget as HTMLElement).getBoundingClientRect();
                      setMenu({ entry: e, x: r.right, y: r.bottom });
                    }}
                  >
                    <I.more size={22} />
                  </button>
                </span>
              </div>
            );
          })}
        </div>
        {listing && (
          <div className="tiny muted foot">
            {entries.length} item{entries.length === 1 ? '' : 's'} · {formatSize(listing.freeBytes)} free<span className="kbd-hint"> · Press <kbd>?</kbd> for shortcuts</span>
          </div>
        )}
      </section>

      {menu && <div className="menu-scrim" aria-hidden="true" />}
      {menu && (
        <div
          className={`menu${menu.ctx ? ' ctx' : ''}`}
          role="menu"
          style={
            menu.ctx
              ? { top: Math.max(8, Math.min(menu.y, window.innerHeight - ((menu.names?.length ?? 1) > 1 ? 410 : 534))), left: Math.max(8, Math.min(menu.x, window.innerWidth - 232)) }
              : { top: Math.min(menu.y + 4, window.innerHeight - 334), left: Math.max(8, menu.x - 220) }
          }
          onMouseDown={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
        >
          {(() => {
            const m = menu.entry;
            const full = join(path, m.name);
            const isDir = m.type === 'dir';
            const run = (fn: () => void) => () => {
              setMenu(null);
              fn();
            };
            if (menu.names && menu.names.length > 1) {
              const paths = menu.names.map((n) => join(path, n));
              const photos = pictures(menu.names);
              const everyFav = menu.names.every((n) => entryOf(n)?.favorite);
              return (
                <>
                  <div className="menu-title">
                    <span className="menu-count">{paths.length}</span>
                    <span>
                      <strong>{paths.length} items selected</strong>
                    </span>
                  </div>
                  {photos.length > 0 && <button className="photo-action" role="menuitem" onClick={run(() => enhance(photos))}>
                    <I.magic /> Enhance ({photos.length})
                  </button>}
                  {(photos.length > 0 || hasVideo(menu.names)) && <button role="menuitem" onClick={run(() => setDialog({ kind: 'date-rename', paths }))}>
                    <I.calendar size={20} /> Rename by date <kbd>F2</kbd>
                  </button>}
                  <button role="menuitem" onClick={run(() => setDialog({ kind: 'move', paths }))}>
                    <I.move size={20} /> Move to…
                  </button>
                  <button role="menuitem" onClick={run(() => setDialog({ kind: 'share-selection', paths }))}>
                    <I.link size={20} /> Share links
                  </button>
                  <button role="menuitem" onClick={run(() => downloadZip(paths))}>
                    <I.zip size={20} /> Download as ZIP
                  </button>
                  <button role="menuitem" onClick={run(() => void toggleFavorite(paths, !everyFav))}>
                    {everyFav ? <StarFilled size={20} /> : <I.star size={20} />} {everyFav ? 'Remove from favorites' : 'Add to favorites'} <kbd>F</kbd>
                  </button>
                  <button role="menuitem" onClick={run(() => setSelected(new Set()))}>
                    <I.close size={20} /> Clear selection <kbd>Esc</kbd>
                  </button>
                  <hr />
                  <button role="menuitem" className="danger-item" onClick={run(() => askDelete(paths))}>
                    <I.trash size={20} /> Move to Trash <kbd>Del</kbd>
                  </button>
                </>
              );
            }
            return (
              <>
                <div className="menu-title">
                  <FileTile name={m.name} isDir={isDir} size={40} />
                  <span>
                    <strong>{m.name}</strong>
                    <span className="muted tiny">{[typeOf(m.name, isDir).label, isDir ? '' : formatSize(m.size)].filter(Boolean).join(' · ')}</span>
                  </span>
                </div>
                <button role="menuitem" className="m-only" onClick={run(() => openEntry(m))}>
                  <I.eye size={20} /> {isDir ? 'Open' : 'Quick Look'}
                </button>
                <button role="menuitem" className="m-only" onClick={run(() => void toggleFavorite([full], !m.favorite))}>
                  {m.favorite ? <StarFilled size={20} /> : <I.star size={20} />} {m.favorite ? 'Remove from favorites' : 'Add to favorites'}
                </button>
                <button role="menuitem" className="m-only" onClick={run(() => share(m))}>
                  <I.link size={20} /> Share link
                </button>
                {!isDir && isRasterName(m.name) && <button className="photo-action" role="menuitem" onClick={run(() => enhance([full]))}>
                  <I.magic /> Enhance
                </button>}
                <button role="menuitem" onClick={run(() => (isDir ? downloadZip([full]) : download(full)))}>
                  <I.download size={20} /> {isDir ? 'Download as ZIP' : 'Download'}
                </button>
                <button role="menuitem" onClick={run(() => setDialog({ kind: 'rename', path: full, isDir }))}>
                  <I.edit size={20} /> Rename <kbd>F2</kbd>
                </button>
                <button role="menuitem" onClick={run(() => setDialog({ kind: 'move', paths: [full] }))}>
                  <I.move size={20} /> Move to…
                </button>
                <button role="menuitem" onClick={run(() => setDialog({ kind: 'stats', path: full, isDir }))}>
                  <I.chart size={20} /> Stats
                </button>
                {isDir ? (
                  <button role="menuitem" onClick={run(() => setDialog({ kind: 'pass', path: full }))}>
                    <I.folderUp size={20} /> Request files
                  </button>
                ) : (
                  <>
                    <button role="menuitem" onClick={run(() => setDialog({ kind: 'versions', path: full }))}>
                      <I.history size={20} /> Version history
                    </button>
                    <button role="menuitem" onClick={run(() => void openPublic(full).catch(fail))}>
                      <I.external size={20} /> Open in new tab
                    </button>
                  </>
                )}
                <hr />
                <button role="menuitem" className="danger-item" onClick={run(() => askDelete([full]))}>
                  <I.trash size={20} /> Move to Trash <kbd>Del</kbd>
                </button>
              </>
            );
          })()}
        </div>
      )}

      {pageDrag && (
        <div className="drop-veil" aria-hidden="true">
          <div className="drop-card">
            <I.upload size={44} />
            <strong>Drop to upload to “{folderName}”</strong>
          </div>
        </div>
      )}

      {peek.card}
      <UploadTray uploads={uploads} />
      <Toasts toasts={toasts.toasts} dismiss={toasts.dismiss} />

      {look && (
        <QuickLook
          items={look.items}
          index={look.index}
          closeRequest={closeAsk}
          startEnhance={look.enhance}
          together={look.together}
          onPathChange={(i, to) => {
            setLook((l) => l && { ...l, items: l.items.map((it, n) => n === i ? { ...it, path: to, name: baseOf(to) } : it) });
            if (i === look.index) navigate({ page: 'files', path, view: to }, { replace: true, state: window.history.state });
          }}
          onStay={() => {
            const at = look.items[look.index];
            if (at) navigate({ page: 'files', path, view: at.path }, { state: { look: true } });
          }}
          onIndex={(i) => {
            setLook({ ...look, index: i });
            const at = look.items[i];
            if (at) navigate({ page: 'files', path, view: at.path }, { replace: true, state: window.history.state });
          }}
          onClose={hideLook}
          onOpenTab={(it) => void openPublic(it.path).catch(fail)}
          onDownload={(it) => (it.isDir ? downloadZip([it.path]) : download(it.path))}
          onDelete={(it) => askDelete([it.path], true)}
          onRename={(it) => {
            hideLook();
            setDialog({ kind: 'rename', path: it.path, isDir: it.isDir });
          }}
          onFavorite={(it) => void toggleFavorite([it.path], !entryOf(baseOf(it.path))?.favorite)}
          onChanged={changed}
        />
      )}

      {conflict && <ConflictModal names={conflict.names} total={conflict.total} hasFolders={conflict.hasFolders} onClose={() => setConflict(null)} onChoose={chooseConflict} />}
      {merging && (
        <MergeModal
          pairs={merging.matches.map((m) => ({ upload: m.upload.file.name, existing: m.existing }))}
          onClose={() => setMerging(null)}
          onSkip={() => chooseMerge('skip')}
          onChoose={chooseMerge}
        />
      )}

      {dialog?.kind === 'download' && <PictureDownload path={dialog.path} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'share' && <ShareModal path={dialog.path} isFolder={dialog.isDir} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'share-selection' && <ShareSelectionModal paths={dialog.paths} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'pass' && <PassModal path={dialog.path} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'folder' && (
        <FolderModal
          onClose={() => setDialog(null)}
          onCreate={async (name) => {
            await api('POST', '/api/folders', { path, name });
            setDialog(null);
            changed();
          }}
        />
      )}
      {dialog?.kind === 'rename' && (
        <RenameModal
          path={dialog.path}
          isDir={dialog.isDir}
          onClose={() => setDialog(null)}
          onRename={async (name) => {
            await api('POST', '/api/rename', { path: dialog.path, name });
            setDialog(null);
            setSelected(new Set());
            changed();
          }}
        />
      )}
      {dialog?.kind === 'date-rename' && (
        <DateRenameModal paths={dialog.paths} onClose={() => setDialog(null)} onRenamed={(message) => {
          setSelected(new Set());
          changed();
          toasts.push(message);
        }} />
      )}
      {dialog?.kind === 'move' && <MoveModal paths={dialog.paths} version={treeVersion} onClose={() => setDialog(null)} onMove={(dest) => move(dialog.paths, dest)} />}
      {dialog?.kind === 'shared-move' && (
        <ConfirmModal
          title="This folder is shared"
          confirm="Move anyway"
          onClose={() => setDialog(null)}
          onConfirm={() => void move(dialog.paths, dialog.dest, true).catch(fail)}
        >
          Anyone with a link to “{dialog.dest ? baseOf(dialog.dest) : 'Home'}” will be able to see what you’re moving in. Move it anyway?
        </ConfirmModal>
      )}
      {dialog?.kind === 'delete' && (
        <ConfirmModal
          title={dialog.paths.length === 1 ? `Move “${baseOf(dialog.paths[0]!)}” to Trash?` : `Move ${dialog.paths.length} items to Trash?`}
          confirm="Move to Trash"
          danger
          onClose={() => setDialog(null)}
          onConfirm={() => {
            const { paths, closeLook } = dialog;
            setDialog(null);
            if (closeLook) hideLook();
            peek.hide();
            void trash(paths);
          }}
        >
          {dialog.paths.length === 1 ? 'It' : 'They'} will wait in the Trash, where you can bring {dialog.paths.length === 1 ? 'it' : 'them'} back. Share and upload links to {dialog.paths.length === 1 ? 'it' : 'them'} are turned off for good, so you would make new ones after a restore.
        </ConfirmModal>
      )}
      {dialog?.kind === 'versions' && <HistoryModal path={dialog.path} onClose={() => setDialog(null)} onChanged={changed} />}
      {dialog?.kind === 'stats' && <StatsModal scope={{ kind: 'path', path: dialog.path, dir: dialog.isDir }} title={baseOf(dialog.path)} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'help' && (
        <Modal title="Keyboard shortcuts" onClose={() => setDialog(null)}>
          <dl className="shortcuts">
            {SHORTCUTS.map(([k, v]) => (
              <div key={k}>
                <dt>
                  <kbd>{k}</kbd>
                </dt>
                <dd>{v}</dd>
              </div>
            ))}
          </dl>
          <p className="tiny muted">Drag rows onto a folder, the left bar, or a breadcrumb to move them. Drop files from your computer anywhere to upload.</p>
          <div className="modal-actions">
            <button className="ghost" onClick={() => setDialog(null)}>
              Close
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
