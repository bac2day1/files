import { useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type TouchEvent as ReactTouchEvent } from 'react';
import { api, formatAgo, formatSize, type Peek } from './api';
import { matches, NO_HOVER } from './device';
import { useEnhancer } from './Enhance';
import { extOf, HTML_PREVIEW_BYTES, isHtmlName, isRasterName, isSvgName, isVideoName, typeOf } from './fileTypes';
import { HistoryModal } from './HistoryModal';
import { FileTile, I } from './Icons';
import { ImageDetails, ZoomFrame } from './ImageDetails';
import { Modal } from './Modals';
import { PhotoViewer, type Section } from './PhotoViewer';
import { StatsModal } from './StatsView';
import { TextDoc, type TextDocApi } from './TextDoc';
import { VideoPlayer } from './VideoPlayer';

const cache = new Map<string, Promise<Peek>>();

export function loadPeek(path: string, full = false): Promise<Peek> {
  const key = `${full ? 'f' : 'h'}:${path}`;
  let p = cache.get(key);
  if (!p) {
    p = api<Peek>('GET', `/api/peek?path=${encodeURIComponent(path)}${full ? '&full=1' : ''}`);
    p.catch(() => cache.delete(key));
    cache.set(key, p);
    if (cache.size > 80) cache.delete(cache.keys().next().value as string);
  }
  return p;
}

export function forgetPeeks() {
  cache.clear();
  tagCache.clear();
}

// Embedded keywords can only be read from these picture formats; anything else has no tags to show.
const TAGGABLE = new Set(['jpeg', 'jpg', 'png', 'webp', 'avif', 'heic', 'heif', 'gif']);
const TAG_FRESH_MS = 15_000;
const tagCache = new Map<string, { at: number; tags: Promise<string[]> }>();

function loadTags(path: string): Promise<string[]> {
  const hit = tagCache.get(path);
  if (hit && Date.now() - hit.at < TAG_FRESH_MS) return hit.tags;
  const tags = api<{ tags: string[] }>('GET', `/api/photos/tags?path=${encodeURIComponent(path)}`).then(
    (r) => r.tags,
    () => [],
  );
  tagCache.set(path, { at: Date.now(), tags });
  if (tagCache.size > 80) tagCache.delete(tagCache.keys().next().value as string);
  return tags;
}

interface Target {
  path: string;
  name: string;
  isDir: boolean;
  x: number;
  y: number;
}

/** Hover preview: a small card with the first lines of a text file, a thumbnail, or what is inside a folder. */
export function useHoverPeek() {
  const [target, setTarget] = useState<Target | null>(null);
  const timer = useRef<number>(0);
  const hovered = useRef<Pick<Target, 'path' | 'name' | 'isDir'> | null>(null);

  const show = useCallback((e: ReactMouseEvent, path: string, name: string, isDir: boolean) => {
    window.clearTimeout(timer.current);
    hovered.current = { path, name, isDir };
    if (matches(NO_HOVER)) return;
    const x = e.clientX;
    const y = e.clientY;
    timer.current = window.setTimeout(() => setTarget({ path, name, isDir, x, y }), 420);
  }, []);
  const hide = useCallback(() => {
    window.clearTimeout(timer.current);
    hovered.current = null;
    setTarget(null);
  }, []);
  // Remembers the row under the pointer (for keyboard shortcuts) without opening a preview.
  const track = useCallback((path: string, name: string, isDir: boolean) => {
    hovered.current = { path, name, isDir };
  }, []);
  // Closes the preview but keeps the row tracked, for leaving the icon/name while still on the row.
  const cancel = useCallback(() => {
    window.clearTimeout(timer.current);
    setTarget(null);
  }, []);
  const current = useCallback(() => hovered.current, []);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  // A click (opening a folder or file, selecting, anything) or Back/Forward closes the card and any card about to appear.
  // Opening something swaps the row out from under the pointer, so the row's own "pointer left" never comes.
  useEffect(() => {
    window.addEventListener('pointerdown', cancel, true);
    window.addEventListener('popstate', cancel);
    return () => {
      window.removeEventListener('pointerdown', cancel, true);
      window.removeEventListener('popstate', cancel);
    };
  }, [cancel]);
  useEffect(() => {
    if (!target) return;
    const off = () => setTarget(null);
    window.addEventListener('scroll', off, true);
    window.addEventListener('keydown', off);
    return () => {
      window.removeEventListener('scroll', off, true);
      window.removeEventListener('keydown', off);
    };
  }, [target]);

  return { show, hide, track, cancel, current, card: target ? <PeekCard target={target} /> : null };
}

function PeekCard({ target }: { target: Target }) {
  const [peek, setPeek] = useState<Peek | null>(null);
  const [failed, setFailed] = useState(false);
  const [tags, setTags] = useState<string[]>([]);
  useEffect(() => {
    let live = true;
    setTags([]);
    if (!target.isDir && TAGGABLE.has(extOf(target.name))) void loadTags(target.path).then((t) => live && setTags(t));
    return () => {
      live = false;
    };
  }, [target.path, target.name, target.isDir]);
  useEffect(() => {
    let live = true;
    setPeek(null);
    setFailed(false);
    loadPeek(target.path).then(
      (p) => live && setPeek(p),
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [target.path]);

  const isPage = isHtmlName(target.name);
  const W = isPage ? 460 : 340;
  const left = Math.min(Math.max(12, target.x + 18), window.innerWidth - W - 12);
  const flip = target.y > window.innerHeight * 0.62;
  const style = flip ? { left, bottom: window.innerHeight - target.y + 14, width: W } : { left, top: target.y + 18, width: W };
  // the page is drawn as a 1100 x 720 window and shrunk to fit the card
  const scale = (W - 24) / 1100;

  return (
    <div className="peek" style={style} role="tooltip">
      <div className="peek-head">
        <FileTile name={target.name} isDir={target.isDir} size={28} />
        <div>
          <strong>{target.name}</strong>
          <div className="muted tiny">
            {peek ? `${typeOf(target.name, target.isDir).label}${target.isDir ? '' : ` · ${formatSize(peek.size)}`} · ${formatAgo(peek.mtime)}` : failed ? 'No preview' : 'Loading…'}
          </div>
        </div>
      </div>
      {peek?.kind === 'text' && isPage && peek.size <= HTML_PREVIEW_BYTES && (
        <div className="peek-page" style={{ height: 720 * scale }}>
          <iframe
            title={`Preview of ${target.name}`}
            sandbox="allow-scripts"
            tabIndex={-1}
            src={`/api/html?path=${encodeURIComponent(target.path)}&v=${Math.round(peek.mtime)}`}
            style={{ transform: `scale(${scale})` }}
          />
        </div>
      )}
      {peek?.kind === 'text' && isPage && peek.size > HTML_PREVIEW_BYTES && (
        <div className="muted tiny">This page is too large for an inline preview.</div>
      )}
      {peek?.kind === 'text' && !isPage && peek.text !== undefined && <pre className="peek-text">{peek.text.split('\n').slice(0, 14).join('\n')}</pre>}
      {peek?.kind === 'image' && isRasterName(target.name) && (
        <>
          <img className={`peek-img${isSvgName(target.name) ? ' svg' : ''}`} alt="" src={`/api/image?path=${encodeURIComponent(target.path)}&v=${Math.round(peek.mtime)}`} />
          <PicTags peek={peek} svg={isSvgName(target.name)} />
          {tags.length > 0 && (
            <div className="peek-tags" aria-label="Tags">
              {tags.slice(0, 12).map((t) => <span key={t}>{t}</span>)}
              {tags.length > 12 && <span className="more">+{tags.length - 12}</span>}
            </div>
          )}
        </>
      )}
      {peek?.kind === 'folder' && (
        <div className="peek-list">
          <div className="muted tiny">
            {peek.folders} folder{peek.folders === 1 ? '' : 's'} · {peek.files} file{peek.files === 1 ? '' : 's'}
          </div>
          {peek.names?.map((n) => (
            <div key={n.name} className="peek-row">
              <FileTile name={n.name} isDir={n.isDir} size={20} />
              <span>{n.name}</span>
            </div>
          ))}
          {(peek.names?.length ?? 0) < (peek.folders ?? 0) + (peek.files ?? 0) && <div className="muted tiny">…and more</div>}
        </div>
      )}
      {peek && (peek.kind === 'video' || peek.kind === 'pdf' || (peek.kind === 'image' && !isRasterName(target.name)) || peek.kind === 'other') && (
        <div className="muted tiny">Press Space for a bigger look.</div>
      )}
    </div>
  );
}

function PicTags({ peek, svg }: { peek: Peek; svg?: boolean }) {
  if (!peek.animated && !peek.converted && !svg) return null;
  return (
    <div className="pic-tags">
      {svg && <span className="pic-tag">Vector drawing</span>}
      {peek.animated && <span className="pic-tag">Animated</span>}
      {peek.converted && <span className="pic-tag">Converted preview</span>}
    </div>
  );
}

function LookPicture({ item, peek, src, onOpenTab }: { item: LookItem; peek: Peek; src: string; onOpenTab: (item: LookItem) => void }) {
  const [failed, setFailed] = useState(false);
  const [tooBig, setTooBig] = useState(false);
  const svg = isSvgName(item.name);
  const onError = () => {
    setFailed(true);
    fetch(src, { credentials: 'same-origin', headers: { Range: 'bytes=0-0' } }).then(
      (r) => setTooBig(r.status === 413),
      () => undefined,
    );
  };
  if (failed) {
    return (
      <div className="look-none">
        <FileTile name={item.name} size={tooBig ? 120 : 72} />
        <p>{tooBig ? 'Too large to preview here. Download it to see the whole picture.' : 'This picture could not be shown. The file itself is fine, and you can still download it.'}</p>
        <button className="primary" onClick={() => onOpenTab(item)}>
          Open in a new tab
        </button>
      </div>
    );
  }
  return (
    <div className={`look-pic${peek.animated || peek.converted || svg ? ' tagged' : ''}`}>
      <ZoomFrame className="look-zoom">
        <img className={`look-img${svg ? ' svg' : ''}`} alt={item.name} src={src} onError={onError} />
      </ZoomFrame>
      <PicTags peek={peek} svg={svg} />
      <div className="look-details">
        <ImageDetails path={item.path} />
      </div>
    </div>
  );
}

export interface LookItem {
  path: string;
  name: string;
  isDir: boolean;
}

function UnsavedModal({ name, saving, onKeep, onDiscard, onSave }: { name: string; saving: boolean; onKeep: () => void; onDiscard: () => void; onSave: () => void }) {
  return (
    <Modal title="Save your changes?" onClose={onKeep}>
      <p className="muted modal-body">“{name}” has edits that have not been saved.</p>
      <div className="modal-actions">
        <button className="ghost" onClick={onKeep}>
          Keep editing
        </button>
        <button className="danger" onClick={onDiscard}>
          Discard
        </button>
        <button className="primary" autoFocus disabled={saving} onClick={onSave}>
          {saving ? 'Saving…' : 'Save'}
        </button>
      </div>
    </Modal>
  );
}

const SECTIONS: Section[] = ['details', 'people', 'versions'];
const savedSection = (): Section => SECTIONS.find((s) => s === localStorage.getItem('viewer-section')) ?? 'details';

/** The big preview (Space, or the eye button). Arrow keys flip through the files in view. Text files are editable here. */
export function QuickLook({
  items,
  index,
  onIndex,
  onClose,
  onOpenTab,
  onDownload,
  onDelete,
  onRename,
  onFavorite,
  onChanged,
  onPathChange,
  startEnhance = false,
  together = false,
  closeRequest = 0,
  onStay,
}: {
  items: LookItem[];
  index: number;
  onIndex: (i: number) => void;
  onClose: () => void;
  onOpenTab: (item: LookItem) => void;
  onDownload: (item: LookItem) => void;
  onDelete?: (item: LookItem) => void;
  onRename?: (item: LookItem) => void;
  onFavorite?: (item: LookItem) => void;
  onChanged?: () => void;
  /** A photo's file name changed (quick rename, or the editor changed its format). */
  onPathChange?: (index: number, path: string) => void;
  /** Open with the Enhance section showing. */
  startEnhance?: boolean;
  /** The pictures in `items` were picked together, so "Enhance all" works through them. */
  together?: boolean;
  /** Bumped when something outside (like the browser's Back button) wants Quick Look closed. Unsaved edits still get asked about. */
  closeRequest?: number;
  /** Called when the person chose to keep editing after such a request. */
  onStay?: () => void;
}) {
  const item = items[index];
  const [peek, setPeek] = useState<Peek | null>(null);
  const [peekPath, setPeekPath] = useState('');
  const [failed, setFailed] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [pending, setPending] = useState<(() => void) | null>(null);
  const [savingLeave, setSavingLeave] = useState(false);
  const [history, setHistory] = useState(false);
  const [stats, setStats] = useState(false);
  const [theater, setTheater] = useState(false);
  const toggleTheater = useCallback(() => setTheater((t) => !t), []);
  const theaterRef = useRef(false);
  const [docKey, setDocKey] = useState(0);
  const [code, setCode] = useState(false);
  const [svgRev, setSvgRev] = useState(0);
  const doc = useRef<TextDocApi>(null);
  const [section, setSection] = useState<Section | null>(() => startEnhance ? 'enhance' : savedSection());
  const [sidebar, setSidebar] = useState(() => startEnhance || (localStorage.getItem('viewer-sidebar') !== 'off' && !window.matchMedia('(max-width: 760px)').matches));
  const [enhanceOpened, setEnhanceOpened] = useState(startEnhance);
  const [following, setFollowing] = useState(true);
  const [blocked, setBlocked] = useState(false);

  const photos = items.filter((it) => !it.isDir && isRasterName(it.name) && !isSvgName(it.name));
  const batch = startEnhance || together ? photos : item && photos.includes(item) ? [item] : [];
  const fresh = useRef({ items, onPathChange, onChanged });
  fresh.current = { items, onPathChange, onChanged };
  const enhancer = useEnhancer({
    active: item?.path ?? '',
    batch: batch.map((b) => b.path),
    enabled: enhanceOpened,
    onChanged: () => { forgetPeeks(); fresh.current.onChanged?.(); },
    onPath: (from, to) => {
      const at = fresh.current.items.findIndex((it) => it.path === from);
      if (at >= 0) fresh.current.onPathChange?.(at, to);
    },
  });
  const busyRef = useRef(false);
  busyRef.current = enhancer.busy;

  useEffect(() => setCode(false), [item?.path]);
  useEffect(() => {
    if (section && section !== 'enhance') localStorage.setItem('viewer-section', section);
    if (section === 'enhance' && sidebar) setEnhanceOpened(true);
  }, [section, sidebar]);
  useEffect(() => { localStorage.setItem('viewer-sidebar', sidebar ? 'on' : 'off'); }, [sidebar]);
  useEffect(() => { if (!enhancer.busy) setBlocked(false); }, [enhancer.busy]);

  // While a batch runs, the viewer follows it, until you look at another photo yourself.
  const workPath = enhancer.work?.path;
  useEffect(() => {
    if (!following || !workPath) return;
    const at = fresh.current.items.findIndex((it) => it.path === workPath);
    if (at >= 0) onIndex(at);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workPath]);
  useEffect(() => {
    if (!workPath) setFollowing(true);
    else if (item?.path !== workPath) setFollowing(false);
  }, [item?.path, workPath]);

  // Flipping between pictures keeps the viewer on screen; its own picture and details swap in when they arrive.
  const loadedName = useRef('');
  useEffect(() => {
    if (!item) return;
    let live = true;
    const still = (n: string) => isRasterName(n) && !isSvgName(n);
    if (!(still(loadedName.current) && still(item.name))) setPeek(null);
    setFailed(false);
    loadPeek(item.path, true).then(
      (p) => {
        if (!live) return;
        loadedName.current = item.name;
        setPeek(p);
        setPeekPath(item.path);
      },
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [item]);

  useEffect(() => setDirty(false), [item?.path]);

  const swipe = useRef<{ x: number; y: number } | null>(null);
  const onTouchStart = (e: ReactTouchEvent) => {
    const t = e.touches[0];
    swipe.current = t ? { x: t.clientX, y: t.clientY } : null;
  };
  const onTouchEnd = (e: ReactTouchEvent) => {
    const s = swipe.current;
    const t = e.changedTouches[0];
    swipe.current = null;
    if (!s || !t || peek?.kind === 'text' || item?.name.toLowerCase().endsWith('.docx')) return;
    const dx = t.clientX - s.x;
    if (Math.abs(dx) < 70 || Math.abs(dx) < Math.abs(t.clientY - s.y) * 1.5) return;
    if (dx < 0 && index < items.length - 1) leave(() => onIndex(index + 1));
    if (dx > 0 && index > 0) leave(() => onIndex(index - 1));
  };

  /** Runs the action now, or after the person decides what to do with unsaved edits. */
  const leave = useCallback(
    (action: () => void) => {
      if (dirty) setPending(() => action);
      else action();
    },
    [dirty],
  );

  const asked = useRef(false);
  const seenRequest = useRef(closeRequest);
  const latest = useRef({ leave, onClose, onStay });
  latest.current = { leave, onClose, onStay };
  /** Closing waits while an enhancement is running, so it is never abandoned half way. */
  const requestClose = useCallback(() => {
    if (busyRef.current) setBlocked(true);
    else leave(onClose);
  }, [leave, onClose]);
  useEffect(() => {
    if (closeRequest === seenRequest.current) return;
    seenRequest.current = closeRequest;
    if (busyRef.current) {
      setBlocked(true);
      latest.current.onStay?.();
      return;
    }
    asked.current = true;
    latest.current.leave(() => {
      asked.current = false;
      latest.current.onClose();
    });
  }, [closeRequest]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest('.photo-map') && e.key !== 'Escape') return;
      if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement || t.isContentEditable) return;
      if (document.querySelector('.backdrop:not(.look) [role="dialog"]')) return;
      const plain = !e.ctrlKey && !e.metaKey && !e.altKey;
      const onControl = /^(BUTTON|A|SUMMARY)$/.test(t.tagName);
      if (e.key === 'Escape' && theaterRef.current) {
        e.preventDefault();
        setTheater(false);
      } else if (e.key === 'Escape' || (e.key === ' ' && !onControl)) {
        e.preventDefault();
        requestClose();
      } else if (e.key === 'ArrowRight' && index < items.length - 1) leave(() => onIndex(index + 1));
      else if (e.key === 'ArrowLeft' && index > 0) leave(() => onIndex(index - 1));
      else if (item && onDelete && e.key === 'Delete') {
        e.preventDefault();
        onDelete(item);
      } else if (item && onRename && e.key === 'F2') {
        e.preventDefault();
        leave(() => onRename(item));
      } else if (item && onFavorite && plain && !onControl && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        onFavorite(item);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [index, item, items.length, leave, requestClose, onIndex, onDelete, onRename, onFavorite]);

  if (!item) return null;
  const q = encodeURIComponent(item.path);
  const ext = extOf(item.name);
  const svg = isSvgName(item.name);
  const word = ext === 'docx';
  const showCode = peek?.kind === 'text' || (word && !!peek) || (svg && peek?.kind === 'image' && code);
  const editing = showCode;
  const watching = peek?.kind === 'video' && isVideoName(item.name);
  const photo = peek?.kind === 'image' && isRasterName(item.name) && !svg && !showCode;
  theaterRef.current = theater && watching;

  return (
    <div className="backdrop look" onMouseDown={(e) => e.target === e.currentTarget && requestClose()}>
      <div className={`lookbox${editing ? ' text' : ''}${theater && watching ? ' theater' : ''}${photo ? ' photo' : ''}`} role="dialog" aria-label={`Preview of ${item.name}`}>
        <div className="look-head">
          <FileTile name={item.name} isDir={item.isDir} size={34} />
          <div className="look-title">
            <strong>{item.name}</strong>
            <span className="muted tiny">
              {typeOf(item.name, item.isDir).label}
              {peek && !item.isDir ? ` · ${formatSize(peek.size)}` : ''}
              {items.length > 1 ? ` · ${index + 1} of ${items.length}` : ''}
            </span>
          </div>
          <div className="look-actions">
            {!item.isDir && (
              <>
                {svg && peek?.kind === 'image' && (
                  <button className="icon-btn" aria-label={code ? 'Show the drawing' : 'Edit the code'} title={code ? 'Show the drawing' : 'Edit the code'} onClick={() => leave(() => setCode((c) => !c))}>
                    <I.eye size={20} />
                  </button>
                )}
                {photo && (
                  <button className="icon-btn" aria-label={sidebar ? 'Hide side panel' : 'Show side panel'} title={sidebar ? 'Hide side panel' : 'Show side panel'}
                    aria-pressed={sidebar} onClick={() => setSidebar((s) => !s)}>
                    <I.sidebar size={20} />
                  </button>
                )}
                <button className="icon-btn" aria-label="Stats: who opened this through share links" title="Who opened this through share links" onClick={() => setStats(true)}>
                  <I.chart size={20} />
                </button>
                {!watching && (
                  <button className="icon-btn" aria-label="Download" title="Download" onClick={() => onDownload(item)}>
                    <I.download size={20} />
                  </button>
                )}
                <button className="icon-btn" aria-label="Open in new tab" title="Open in new tab" onClick={() => onOpenTab(item)}>
                  <I.external size={20} />
                </button>
              </>
            )}
            <button className="icon-btn big" aria-label="Close preview" title="Close" onClick={requestClose}>
              <I.close size={22} />
            </button>
          </div>
        </div>
        {blocked && enhancer.busy && <div className="look-note" role="alert">An enhancement is still running. You can close this once it finishes.</div>}
        <div className={`look-body${editing ? ' text' : ''}${photo ? ' photo' : ''}`} onTouchStart={onTouchStart} onTouchEnd={onTouchEnd}>
          {items.length > 1 && index > 0 && (
            <button className="look-nav left" aria-label="Previous file" onClick={() => leave(() => onIndex(index - 1))}>
              <span style={{ transform: 'rotate(180deg)', display: 'inline-flex' }}>
                <I.chevron size={26} />
              </span>
            </button>
          )}
          {failed && <div className="muted">Could not load a preview.</div>}
          {!failed && !peek && <div className="muted">Loading…</div>}
          {showCode && (
            <TextDoc
              key={`${item.path}:${docKey}`}
              ref={doc}
              path={item.path}
              name={item.name}
              isMarkdown={ext === 'md'}
              isWord={word}
              onDirty={setDirty}
              onSaved={() => {
                setSvgRev((r) => r + 1);
                onChanged?.();
              }}
              onHistory={() => setHistory(true)}
              fallback={(reason) =>
                word ? (
                  <div className="look-none">
                    <FileTile name={item.name} size={reason ? 120 : 72} />
                    {reason && <p>{reason.replace(/\.$/, '')}. Download it to open it in Word.</p>}
                    <button className="primary" onClick={() => onDownload(item)}>
                      Download
                    </button>
                  </div>
                ) : (
                  <pre className="look-text" tabIndex={0}>
                    {peek?.text}
                    {peek?.truncated ? '\n\n… (showing the beginning of this file)' : ''}
                  </pre>
                )
              }
            />
          )}
          {photo && peek && (
            <PhotoViewer
              item={item}
              items={items}
              index={index}
              peek={peek}
              stale={peekPath !== item.path}
              e={enhancer}
              batch={batch}
              section={section}
              setSection={setSection}
              sidebar={sidebar}
              following={following}
              onFollow={() => {
                setFollowing(true);
                const at = items.findIndex((it) => it.path === workPath);
                if (at >= 0) onIndex(at);
              }}
              onIndex={onIndex}
              onChanged={() => { forgetPeeks(); onChanged?.(); }}
              onHistory={() => setHistory(true)}
            />
          )}
          {peek?.kind === 'image' && svg && isRasterName(item.name) && !showCode && (
            <LookPicture key={`${item.path}:${svgRev}`} item={item} peek={peek} src={`/api/image?path=${q}&v=${svgRev || Math.round(peek.mtime)}`} onOpenTab={onOpenTab} />
          )}
          {watching && <VideoPlayer key={item.path} src={`/api/media?path=${q}`} theater={theater} onTheater={toggleTheater} onDownload={() => onDownload(item)} />}
          {peek?.kind === 'folder' && (
            <div className="look-folder">
              <p className="muted">
                {peek.folders} folder{peek.folders === 1 ? '' : 's'} and {peek.files} file{peek.files === 1 ? '' : 's'}
              </p>
              {peek.names?.map((n) => (
                <div key={n.name} className="peek-row big">
                  <FileTile name={n.name} isDir={n.isDir} size={32} />
                  <span>{n.name}</span>
                </div>
              ))}
            </div>
          )}
          {peek && ['pdf', 'other'].includes(peek.kind) && !word && (
            <div className="look-none">
              <FileTile name={item.name} size={72} />
              <p>{peek.kind === 'pdf' ? 'PDFs open in their own tab for a safe, full-size view.' : `No built-in preview for .${ext || 'this'} files.`}</p>
              <button className="primary" onClick={() => onOpenTab(item)}>
                Open in a new tab
              </button>
            </div>
          )}
          {peek?.kind === 'image' && !isRasterName(item.name) && (
            <div className="look-none">
              <FileTile name={item.name} size={72} />
              <p>This kind of picture can contain scripts, so it is not shown inline. It opens safely on the sharing site.</p>
              <button className="primary" onClick={() => onOpenTab(item)}>
                Open in a new tab
              </button>
            </div>
          )}
          {items.length > 1 && index < items.length - 1 && (
            <button className="look-nav right" aria-label="Next file" onClick={() => leave(() => onIndex(index + 1))}>
              <I.chevron size={26} />
            </button>
          )}
        </div>
      </div>
      {pending && (
        <UnsavedModal
          name={item.name}
          saving={savingLeave}
          onKeep={() => {
            setPending(null);
            if (asked.current) onStay?.();
            asked.current = false;
          }}
          onDiscard={() => {
            const go = pending;
            asked.current = false;
            setPending(null);
            setDirty(false);
            go();
          }}
          onSave={async () => {
            setSavingLeave(true);
            const ok = (await doc.current?.save()) ?? true;
            setSavingLeave(false);
            if (!ok) return setPending(null);
            const go = pending;
            setPending(null);
            setDirty(false);
            go();
          }}
        />
      )}
      {history && (
        <HistoryModal
          path={item.path}
          onClose={() => setHistory(false)}
          onChanged={() => {
            setDocKey((k) => k + 1);
            onChanged?.();
          }}
        />
      )}
      {stats && <StatsModal scope={{ kind: 'path', path: item.path, dir: false }} title={item.name} onClose={() => setStats(false)} />}
    </div>
  );
}
