import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, api, baseOf, formatSize, type SearchHit } from './api';
import { downloadFile, downloadZip, openPublic } from './actions';
import { COMPACT, useMedia } from './device';
import { ConfirmModal, MoveModal, RenameModal, type ToastData } from './Dialogs';
import { HistoryModal } from './HistoryModal';
import { useHitPeek } from './HitPeek';
import { FileTile, I, StarFilled } from './Icons';
import { useOnLive } from './live';
import { PassModal, ShareModal } from './Modals';
import { QuickLook, forgetPeeks } from './Peek';
import { isRasterName, pictureTitle, typeOf } from './fileTypes';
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
  | { kind: 'pass'; path: string }
  | { kind: 'rename'; path: string; isDir: boolean }
  | { kind: 'move'; paths: string[] }
  | { kind: 'shared-move'; paths: string[]; dest: string }
  | { kind: 'versions'; path: string }
  | { kind: 'delete'; path: string; closeLook?: boolean }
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
  const [look, setLook] = useState<{ items: { path: string; name: string; isDir: boolean }[]; index: number; enhance: boolean } | null>(null);
  const [status, setStatus] = useState<{ files: number; textFiles: number } | null>(null);
  const [menu, setMenu] = useState<{ hit: SearchHit; x: number; y: number } | null>(null);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [tick, setTick] = useState(0);
  const [treeVersion, setTreeVersion] = useState(0);
  const quiet = useRef(false);
  const compact = useMedia(COMPACT);
  const peek = useHitPeek(query);

  useEffect(() => {
    let live = true;
    const refreshing = quiet.current;
    quiet.current = false;
    if (!refreshing) setHits(null);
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

  const toggleFavorite = async (h: SearchHit, favorite: boolean) => {
    try {
      await api('POST', '/api/favorites', { path: h.path, favorite });
      changed();
      push(favorite ? `“${h.name}” added to favorites` : `“${h.name}” removed from favorites`);
    } catch (err) {
      fail(err);
    }
  };

  const trash = async (path: string) => {
    try {
      const r = await api<{ trashed: string[]; failed: { error: string }[] }>('POST', '/api/delete', { paths: [path] });
      changed();
      if (r.failed.length) push(r.failed[0]!.error, { tone: 'error' });
      if (r.trashed.length) {
        push(`“${baseOf(path)}” moved to Trash`, {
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
    changed();
    if (r.failed.length) push(r.failed[0]!.error, { tone: 'error' });
    else if (r.moved.length) push(`Moved “${baseOf(r.moved[0]!)}” to ${dest ? baseOf(dest) : 'Home'}`);
  };

  const files = (hits ?? []).filter((h) => h.type === 'file');
  const inFolder = here && !!scopePath;
  const lookItems = files.map((h) => ({ path: h.path, name: h.name, isDir: false }));
  const folderOf = (h: SearchHit) => (h.type === 'dir' ? h.path : h.dir);
  const openHit = (h: SearchHit) => {
    peek.hide();
    if (h.type === 'dir') onGoto(h.path);
    else setLook({ items: lookItems, index: files.indexOf(h), enhance: false });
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

      <div className="panel list">
        {hits === null && <div className="empty muted">Searching…</div>}
        {hits?.length === 0 && (
          <div className="empty">
            <I.search size={32} />
            <strong>Nothing found</strong>
            <span className="muted">Try fewer or different words. Only file names and text inside text files are searched.</span>
          </div>
        )}
        {hits?.map((h) => {
          const isDir = h.type === 'dir';
          return (
            <div className="hit" key={h.path} onMouseMove={(e) => peek.over(e, h)} onMouseLeave={peek.hide}>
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
                <button role="menuitem" onClick={run(() => void toggleFavorite(m, !m.favorite))}>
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
                <button role="menuitem" className="danger-item" onClick={run(() => setDialog({ kind: 'delete', path: m.path }))}>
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
          onPathChange={(i, to) => setLook((l) => l && { ...l, items: l.items.map((it, n) => n === i ? { ...it, path: to, name: baseOf(to) } : it) })}
          onIndex={(i) => setLook((l) => l && { ...l, index: i })}
          onClose={() => setLook(null)}
          onOpenTab={(it) => void openPublic(it.path).catch((e: Error) => onError(e.message))}
          onDownload={(it) => download(it.path)}
          onDelete={(it) => setDialog({ kind: 'delete', path: it.path, closeLook: true })}
          onRename={(it) => {
            setLook(null);
            setDialog({ kind: 'rename', path: it.path, isDir: it.isDir });
          }}
          onFavorite={(it) => {
            const h = files.find((f) => f.path === it.path);
            if (h) void toggleFavorite(h, !h.favorite);
          }}
          onChanged={changed}
        />
      )}

      {dialog?.kind === 'download' && <PictureDownload path={dialog.path} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'share' && <ShareModal path={dialog.path} isFolder={dialog.isDir} onClose={() => setDialog(null)} />}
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
          title={`Move “${baseOf(dialog.path)}” to Trash?`}
          confirm="Move to Trash"
          danger
          onClose={() => setDialog(null)}
          onConfirm={() => {
            const { path, closeLook } = dialog;
            setDialog(null);
            if (closeLook) setLook(null);
            void trash(path);
          }}
        >
          It will wait in the Trash, where you can bring it back. Share and upload links to it are turned off for good, so you would make new ones after a restore.
        </ConfirmModal>
      )}
      {dialog?.kind === 'versions' && <HistoryModal path={dialog.path} onClose={() => setDialog(null)} onChanged={changed} />}
    </>
  );
}
