import { useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { ApiError, api, baseOf, formatSize, type SearchHit } from './api';
import { downloadFile, downloadZip, openPublic } from './actions';
import { COMPACT, NO_HOVER, useMedia } from './device';
import { ConfirmModal, DateRenameModal, MoveModal, RenameModal, type ToastData } from './Dialogs';
import { HistoryModal } from './HistoryModal';
import { useHitPeek } from './HitPeek';
import { FileTile, I, StarFilled } from './Icons';
import { useOnLive } from './live';
import { PassModal, ShareModal, ShareSelectionModal } from './Modals';
import { QuickLook, forgetPeeks } from './Peek';
import { isRasterName, isVideoName, pictureTitle, typeOf } from './fileTypes';
import { PictureDownload } from './PictureDownload';

const TYPES = [
  { id: 'all', label: 'Everything' },
  { id: 'text', label: 'Documents' },
  { id: 'image', label: 'Pictures' },
  { id: 'video', label: 'Videos' },
  { id: 'pdf', label: 'PDFs' },
  { id: 'folder', label: 'Folders' },
];

const VIA: Record<SearchHit['via'], string> = { name: 'Name match', words: 'Found inside', meaning: 'Similar meaning' };

const STRENGTH: Record<SearchHit['strength'], { label: string; bars: number; why: string }> = {
  strong: { label: 'Strong', bars: 3, why: 'The name holds your whole search, or every word appears just as you typed it.' },
  good: { label: 'Good', bars: 2, why: 'Every word was found, some through close spellings or the start of a longer word.' },
  possible: { label: 'Possible', bars: 1, why: 'Found through words with a similar meaning, or only part of your search matched.' },
};

/** A three-bar signal: more bars, better match. */
function Strength({ hit, compact }: { hit: SearchHit; compact?: boolean }) {
  const s = STRENGTH[hit.strength];
  return (
    <span className={`strength s-${hit.strength}${compact ? ' compact' : ''}`} title={`${s.label} match. ${s.why}`} aria-label={`${s.label} match, ${VIA[hit.via].toLowerCase()}`}>
      <svg viewBox="0 0 14 12" aria-hidden="true">
        {[0, 1, 2].map((i) => (
          <rect key={i} x={i * 5} y={8 - i * 4} width="3.4" height={4 + i * 4} rx="1" className={i < s.bars ? 'on' : ''} />
        ))}
      </svg>
      <b>{s.label}</b>
      {!compact && <span className="via-text"> · {VIA[hit.via]}</span>}
    </span>
  );
}

type Dialog =
  | { kind: 'download'; path: string }
  | { kind: 'share'; path: string; isDir: boolean }
  | { kind: 'share-selection'; paths: string[] }
  | { kind: 'pass'; path: string }
  | { kind: 'rename'; path: string; isDir: boolean }
  | { kind: 'date-rename'; paths: string[] }
  | { kind: 'move'; paths: string[] }
  | { kind: 'shared-move'; paths: string[]; dest: string }
  | { kind: 'versions'; path: string }
  | { kind: 'delete'; paths: string[]; closeLook?: boolean }
  | null;

export function SearchView({
  query,
  scopePath,
  type,
  here,
  onType,
  onHere,
  onGoto,
  onExpired,
  onError,
  onChanged,
  push,
}: {
  query: string;
  scopePath: string;
  type: string;
  here: boolean;
  onType: (type: string) => void;
  onHere: (here: boolean) => void;
  onGoto: (dir: string) => void;
  onExpired: () => void;
  onError: (msg: string) => void;
  onChanged: () => void;
  push: (text: string, opts?: Pick<ToastData, 'action' | 'tone'>) => void;
}) {
  const setType = onType;
  const setHere = onHere;
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [meaningUsed, setMeaningUsed] = useState(false);
  const [look, setLook] = useState<{ items: { path: string; name: string; isDir: boolean }[]; index: number; enhance: boolean; together?: boolean } | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [anchor, setAnchor] = useState('');
  const [status, setStatus] = useState<{ files: number; textFiles: number } | null>(null);
  const [menu, setMenu] = useState<{ hit: SearchHit; x: number; y: number } | null>(null);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [tick, setTick] = useState(0);
  const [treeVersion, setTreeVersion] = useState(0);
  const quiet = useRef(false);
  const compact = useMedia(COMPACT);
  const touch = useMedia(NO_HOVER);
  const peek = useHitPeek(query);
  const selbarEl = useRef<HTMLDivElement>(null);
  const listEl = useRef<HTMLDivElement>(null);
  const lastSel = useRef({ count: 0, allFav: false });

  useEffect(() => {
    let live = true;
    const refreshing = quiet.current;
    quiet.current = false;
    if (!refreshing) {
      setHits(null);
      setSelected(new Set());
    }
    const t = window.setTimeout(async () => {
      try {
        const q = new URLSearchParams({ q: query, mode: 'smart', type });
        if (here && scopePath) q.set('path', scopePath);
        const res = await api<{ hits: SearchHit[]; meaningUsed: boolean }>('GET', `/api/search?${q}`);
        if (live) {
          setHits(res.hits);
          setMeaningUsed(res.meaningUsed);
        }
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) return onExpired();
        if (live) {
          setHits([]);
          onError((err as Error).message);
        }
      }
    }, refreshing ? 0 : 220);
    return () => {
      live = false;
      window.clearTimeout(t);
    };
  }, [query, type, here, scopePath, tick, onExpired, onError]);

  useEffect(() => {
    api<{ files: number; textFiles: number }>('GET', '/api/search/status').then(setStatus, () => {});
  }, [hits]);

  // Drop picks that are no longer in the results (after a move, delete or refresh).
  useEffect(() => {
    if (!hits) return;
    const present = new Set(hits.map((h) => h.path));
    setSelected((s) => (s.size === 0 || [...s].every((p) => present.has(p)) ? s : new Set([...s].filter((p) => present.has(p)))));
  }, [hits]);

  // Tell the pinned header how tall the selection bar is, so it sticks just below it.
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

  useEffect(() => {
    if (!picking) return;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (e.key === 'Escape' && !document.querySelector('[role="dialog"]') && !(t instanceof HTMLInputElement)) setSelected(new Set());
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [picking]);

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

  const changed = useCallback(() => {
    forgetPeeks();
    quiet.current = true;
    setTick((n) => n + 1);
    setTreeVersion((n) => n + 1);
    onChanged();
  }, [onChanged]);

  // Results refresh in place when the drive changes elsewhere.
  useOnLive(() => {
    forgetPeeks();
    quiet.current = true;
    setTick((n) => n + 1);
    setTreeVersion((n) => n + 1);
  });

  const download = (file: string) => isRasterName(file) ? setDialog({ kind: 'download', path: file }) : downloadFile(file);
  const fail = (err: unknown) => {
    if (err instanceof ApiError && err.status === 401) return onExpired();
    push((err as Error).message, { tone: 'error' });
  };

  const toggleFavorite = async (paths: string[], favorite: boolean) => {
    try {
      await Promise.all(paths.map((p) => api('POST', '/api/favorites', { path: p, favorite })));
      changed();
      const what = paths.length === 1 ? `“${baseOf(paths[0]!)}”` : `${paths.length} items`;
      push(favorite ? `${what} added to favorites` : `${what} removed from favorites`);
    } catch (err) {
      fail(err);
    }
  };

  const trash = async (paths: string[]) => {
    try {
      const r = await api<{ trashed: string[]; failed: { error: string }[] }>('POST', '/api/delete', { paths });
      setSelected(new Set());
      changed();
      if (r.failed.length) push(r.failed[0]!.error, { tone: 'error' });
      if (r.trashed.length) {
        const what = paths.length === 1 ? `“${baseOf(paths[0]!)}”` : `${r.trashed.length} items`;
        push(`${what} moved to Trash`, {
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

  const move = async (paths: string[], dest: string, confirmShared = false): Promise<void> => {
    const r = await api<{ moved: string[]; failed: { error: string }[]; needsConfirm: boolean }>('POST', '/api/move', { paths, dest, confirmShared });
    if (r.needsConfirm) {
      setDialog({ kind: 'shared-move', paths, dest });
      return;
    }
    setDialog(null);
    setSelected(new Set());
    changed();
    if (r.failed.length) push(r.failed[0]!.error, { tone: 'error' });
    else if (r.moved.length) push(`Moved ${r.moved.length === 1 ? `“${baseOf(r.moved[0]!)}”` : `${r.moved.length} items`} to ${dest ? baseOf(dest) : 'Home'}`);
  };

  const all = hits ?? [];
  const files = all.filter((h) => h.type === 'file');
  const inFolder = here && !!scopePath;
  const lookItems = files.map((h) => ({ path: h.path, name: h.name, isDir: false }));
  const folderOf = (h: SearchHit) => (h.type === 'dir' ? h.path : h.dir);
  const openHit = (h: SearchHit) => {
    peek.hide();
    if (h.type === 'dir') onGoto(h.path);
    else setLook({ items: lookItems, index: files.indexOf(h), enhance: false });
  };

  const chosenHits = all.filter((h) => selected.has(h.path));
  const selectedPaths = chosenHits.map((h) => h.path);
  const selectedPictures = chosenHits.filter((h) => h.type === 'file' && isRasterName(h.name)).map((h) => h.path);
  const allFav = chosenHits.length > 0 && chosenHits.every((h) => h.favorite);
  if (selected.size > 0) lastSel.current = { count: selected.size, allFav };
  const enhance = (paths: string[]) => setLook({ items: paths.map((p) => ({ path: p, name: baseOf(p), isDir: false })), index: 0, enhance: true, together: paths.length > 1 });

  const toggleCheck = (path: string) => {
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(path)) n.delete(path);
      else n.add(path);
      return n;
    });
    setAnchor(path);
  };

  // Click, Ctrl/⌘-click and Shift-click pick results the same way they pick files in a folder.
  const pick = (e: ReactMouseEvent, path: string) => {
    if (e.shiftKey && anchor) {
      const a = all.findIndex((x) => x.path === anchor);
      const b = all.findIndex((x) => x.path === path);
      if (a >= 0 && b >= 0) {
        const [lo, hi] = a < b ? [a, b] : [b, a];
        setSelected(new Set(all.slice(lo, hi + 1).map((x) => x.path)));
        return;
      }
    }
    if (e.ctrlKey || e.metaKey) toggleCheck(path);
    else if (selected.has(path) && e.detail < 2) toggleCheck(path);
    else {
      setSelected(new Set([path]));
      setAnchor(path);
    }
  };

  return (
    <>
      <h1 className="page-title">Results for “{query}”</h1>
      <div className="filters search-filters">
        <div className="seg" role="group" aria-label="Where to search">
          <button className={!inFolder ? 'on' : ''} onClick={() => setHere(false)}>
            Everywhere
          </button>
          <button className={inFolder ? 'on' : ''} disabled={!scopePath} onClick={() => setHere(true)} title={scopePath ? scopePath : 'Open a folder first, then search, to look only inside it'}>
            This folder
          </button>
        </div>
        <div className="type-chips">
          {TYPES.map((t) => (
            <button key={t.id} className={`chip-btn${type === t.id ? ' on' : ''}`} aria-pressed={type === t.id} onClick={() => setType(t.id)}>
              {t.label}
            </button>
          ))}
        </div>
      </div>

      <div ref={selbarEl} className={`selbar${selected.size > 0 ? '' : ' idle'}`} role="toolbar" aria-label="Selected items" inert={selected.size === 0} aria-hidden={selected.size === 0}>
        <strong>{selected.size || lastSel.current.count} selected</strong>
        {selectedPictures.length > 0 && (
          <button className="ghost icon-text" aria-label="Enhance" title="Enhance" onClick={() => enhance(selectedPictures)}>
            <I.magic /> <span className="lbl">Enhance</span>
          </button>
        )}
        {(selectedPictures.length > 0 || chosenHits.some((h) => h.type === 'file' && isVideoName(h.name))) && (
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
        <button className="danger icon-text" aria-label="Delete" onClick={() => selectedPaths.length > 0 && setDialog({ kind: 'delete', paths: selectedPaths })}>
          <I.trash size={20} /> <span className="lbl">Delete</span>
        </button>
        <button className="icon-btn" aria-label="Clear selection" onClick={() => setSelected(new Set())}>
          <I.close size={20} />
        </button>
      </div>

      <div ref={listEl} className="panel list hits">
        {hits === null && <div className="empty muted">Searching…</div>}
        {hits?.length === 0 && (
          <div className="empty">
            <I.search size={32} />
            <strong>Nothing found</strong>
            <span className="muted">Try fewer or different words. Only file names and text inside text files are searched.</span>
          </div>
        )}
        {all.length > 0 && (
          <div className="hit-head">
            <input
              type="checkbox"
              aria-label="Select all results"
              checked={selected.size === all.length}
              onChange={(e) => setSelected(e.target.checked ? new Set(all.map((x) => x.path)) : new Set())}
            />
            <span className="muted">{all.length} {all.length === 1 ? 'result' : 'results'}</span>
          </div>
        )}
        {all.map((h) => {
          const isDir = h.type === 'dir';
          const on = selected.has(h.path);
          return (
            <div
              className={`hit${on ? ' sel' : ''}`}
              key={h.path}
              onMouseMove={(e) => peek.over(e, h)}
              onMouseLeave={peek.hide}
              onClick={(ev) => {
                if ((ev.target as HTMLElement).closest('button, input, a')) return;
                if (touch) {
                  if (selected.size > 0) toggleCheck(h.path);
                } else pick(ev, h.path);
              }}
              onDoubleClick={(ev) => {
                if (!touch && !(ev.target as HTMLElement).closest('button, input, a')) openHit(h);
              }}
            >
              <span className="hit-check">
                <input type="checkbox" aria-label={`Select ${h.name}`} checked={on} onChange={() => toggleCheck(h.path)} />
              </span>
              <FileTile name={h.name} isDir={isDir} size={44} />
              <div className="hit-main">
                <span className="hit-title">
                  <button className="hit-name" title={h.name} onClick={() => openHit(h)}>
                    {isDir ? h.name : pictureTitle(h.name)}
                  </button>
                  {h.favorite && (
                    <span className="fav-dot" title="Favorite">
                      <StarFilled size={14} />
                    </span>
                  )}
                  <Strength hit={h} compact />
                </span>
                <div className="muted tiny hit-path">
                  {h.dir ? h.dir.split('/').join(' / ') : 'Home'}
                  {!isDir && ` · ${formatSize(h.size)}`}
                </div>
                {h.snippet && (
                  <div className="snippet">
                    {h.snippet.map((s, i) => (s.m ? <mark key={i}>{s.t}</mark> : <span key={i}>{s.t}</span>))}
                  </div>
                )}
              </div>
              <Strength hit={h} />
              <span className="row-actions">
                {!isDir && (
                  <button className="act" aria-label={`Download ${h.name}`} title="Download" onClick={() => download(h.path)}>
                    <I.download />
                  </button>
                )}
                <button className="act" aria-label={`Go to the folder of ${h.name}`} title="Go to folder" onClick={() => onGoto(folderOf(h))}>
                  <I.folder />
                </button>
                <button
                  className="act"
                  aria-label={`More for ${h.name}`}
                  aria-haspopup="menu"
                  title="More"
                  onMouseDown={(ev) => ev.stopPropagation()}
                  onClick={(ev) => {
                    peek.hide();
                    const r = (ev.currentTarget as HTMLElement).getBoundingClientRect();
                    setMenu({ hit: h, x: r.right, y: r.bottom });
                  }}
                >
                  <I.more />
                </button>
              </span>
            </div>
          );
        })}
      </div>
      <div className="tiny muted foot">
        {meaningUsed ? 'Smart search runs on this server only; nothing is sent anywhere. ' : ''}
        {status ? `${status.files} files indexed, ${status.textFiles} readable as text.` : ''}
      </div>

      {peek.card}

      {menu && <div className="menu-scrim" aria-hidden="true" />}
      {menu && (
        <div
          className="menu"
          role="menu"
          style={{ top: Math.max(8, Math.min(menu.y + 4, window.innerHeight - 450)), left: Math.max(8, menu.x - 220) }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          {(() => {
            const m = menu.hit;
            const isDir = m.type === 'dir';
            const run = (fn: () => void) => () => {
              setMenu(null);
              fn();
            };
            return (
              <>
                <div className="menu-title">
                  <FileTile name={m.name} isDir={isDir} size={40} />
                  <span>
                    <strong>{m.name}</strong>
                    <span className="muted tiny">{[typeOf(m.name, isDir).label, isDir ? '' : formatSize(m.size)].filter(Boolean).join(' · ')}</span>
                  </span>
                </div>
                <button role="menuitem" onClick={run(() => openHit(m))}>
                  <I.eye size={20} /> {isDir ? 'Open' : 'Quick Look'}
                </button>
                <button role="menuitem" onClick={run(() => onGoto(folderOf(m)))}>
                  <I.folder size={20} /> Go to folder
                </button>
                <button role="menuitem" onClick={run(() => void toggleFavorite([m.path], !m.favorite))}>
                  {m.favorite ? <StarFilled size={20} /> : <I.star size={20} />} {m.favorite ? 'Remove from favorites' : 'Add to favorites'}
                </button>
                <button role="menuitem" onClick={run(() => setDialog({ kind: 'share', path: m.path, isDir }))}>
                  <I.link size={20} /> Share link
                </button>
                {!isDir && isRasterName(m.name) && <button className="photo-action" role="menuitem" onClick={run(() => setLook({ items: [{ path: m.path, name: m.name, isDir: false }], index: 0, enhance: true }))}>
                  <I.magic /> Enhance
                </button>}
                <button role="menuitem" onClick={run(() => (isDir ? downloadZip([m.path]) : download(m.path)))}>
                  <I.download size={20} /> {isDir ? 'Download as ZIP' : 'Download'}
                </button>
                <button role="menuitem" onClick={run(() => setDialog({ kind: 'rename', path: m.path, isDir }))}>
                  <I.edit size={20} /> Rename
                </button>
                <button role="menuitem" onClick={run(() => setDialog({ kind: 'move', paths: [m.path] }))}>
                  <I.move size={20} /> Move to…
                </button>
                {isDir ? (
                  <button role="menuitem" onClick={run(() => setDialog({ kind: 'pass', path: m.path }))}>
                    <I.folderUp size={20} /> Request files
                  </button>
                ) : (
                  <>
                    <button role="menuitem" onClick={run(() => setDialog({ kind: 'versions', path: m.path }))}>
                      <I.history size={20} /> Version history
                    </button>
                    <button role="menuitem" onClick={run(() => void openPublic(m.path).catch(fail))}>
                      <I.external size={20} /> Open in new tab
                    </button>
                  </>
                )}
                <hr />
                <button role="menuitem" className="danger-item" onClick={run(() => setDialog({ kind: 'delete', paths: [m.path] }))}>
                  <I.trash size={20} /> Move to Trash
                </button>
              </>
            );
          })()}
        </div>
      )}

      {look && (
        <QuickLook
          items={look.items}
          index={look.index}
          startEnhance={look.enhance}
          together={look.together}
          onPathChange={(i, to) => setLook((l) => l && { ...l, items: l.items.map((it, n) => n === i ? { ...it, path: to, name: baseOf(to) } : it) })}
          onIndex={(i) => setLook((l) => l && { ...l, index: i })}
          onClose={() => setLook(null)}
          onOpenTab={(it) => void openPublic(it.path).catch((e: Error) => onError(e.message))}
          onDownload={(it) => download(it.path)}
          onDelete={(it) => setDialog({ kind: 'delete', paths: [it.path], closeLook: true })}
          onRename={(it) => {
            setLook(null);
            setDialog({ kind: 'rename', path: it.path, isDir: it.isDir });
          }}
          onFavorite={(it) => {
            const h = files.find((f) => f.path === it.path);
            if (h) void toggleFavorite([h.path], !h.favorite);
          }}
          onChanged={changed}
        />
      )}

      {dialog?.kind === 'download' && <PictureDownload path={dialog.path} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'share' && <ShareModal path={dialog.path} isFolder={dialog.isDir} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'share-selection' && <ShareSelectionModal paths={dialog.paths} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'pass' && <PassModal path={dialog.path} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'rename' && (
        <RenameModal
          path={dialog.path}
          isDir={dialog.isDir}
          onClose={() => setDialog(null)}
          onRename={async (name) => {
            await api('POST', '/api/rename', { path: dialog.path, name });
            setDialog(null);
            changed();
          }}
        />
      )}
      {dialog?.kind === 'date-rename' && (
        <DateRenameModal paths={dialog.paths} onClose={() => setDialog(null)} onRenamed={(message) => {
          setSelected(new Set());
          changed();
          push(message);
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
            if (closeLook) setLook(null);
            void trash(paths);
          }}
        >
          It will wait in the Trash, where you can bring it back. Share and upload links to it are turned off for good, so you would make new ones after a restore.
        </ConfirmModal>
      )}
      {dialog?.kind === 'versions' && <HistoryModal path={dialog.path} onClose={() => setDialog(null)} onChanged={changed} />}
    </>
  );
}
