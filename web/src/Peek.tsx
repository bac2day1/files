import { useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { api, formatSize, formatWhen, type Peek } from './api';
import { extOf, isRasterName, isVideoName, typeOf } from './fileTypes';
import { FileTile, I } from './Icons';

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

  const show = useCallback((e: ReactMouseEvent, path: string, name: string, isDir: boolean) => {
    window.clearTimeout(timer.current);
    const x = e.clientX;
    const y = e.clientY;
    timer.current = window.setTimeout(() => setTarget({ path, name, isDir, x, y }), 420);
  }, []);
  const hide = useCallback(() => {
    window.clearTimeout(timer.current);
    setTarget(null);
  }, []);
  useEffect(() => () => window.clearTimeout(timer.current), []);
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

  return { show, hide, card: target ? <PeekCard target={target} /> : null };
}

function PeekCard({ target }: { target: Target }) {
  const [peek, setPeek] = useState<Peek | null>(null);
  const [failed, setFailed] = useState(false);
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

  const W = 340;
  const left = Math.min(Math.max(12, target.x + 18), window.innerWidth - W - 12);
  const flip = target.y > window.innerHeight * 0.62;
  const style = flip ? { left, bottom: window.innerHeight - target.y + 14, width: W } : { left, top: target.y + 18, width: W };

  return (
    <div className="peek" style={style} role="tooltip">
      <div className="peek-head">
        <FileTile name={target.name} isDir={target.isDir} size={28} />
        <div>
          <strong>{target.name}</strong>
          <div className="muted tiny">
            {peek ? `${typeOf(target.name, target.isDir).label}${target.isDir ? '' : ` · ${formatSize(peek.size)}`} · ${formatWhen(peek.mtime)}` : failed ? 'No preview' : 'Loading…'}
          </div>
        </div>
      </div>
      {peek?.kind === 'text' && peek.text !== undefined && <pre className="peek-text">{peek.text.split('\n').slice(0, 14).join('\n')}</pre>}
      {peek?.kind === 'image' && isRasterName(target.name) && <img className="peek-img" alt="" src={`/api/image?path=${encodeURIComponent(target.path)}`} />}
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

export interface LookItem {
  path: string;
  name: string;
  isDir: boolean;
}

/** The big preview (Space, or the eye button). Arrow keys flip through the files in view. */
export function QuickLook({
  items,
  index,
  onIndex,
  onClose,
  onOpenTab,
  onDownload,
}: {
  items: LookItem[];
  index: number;
  onIndex: (i: number) => void;
  onClose: () => void;
  onOpenTab: (item: LookItem) => void;
  onDownload: (item: LookItem) => void;
}) {
  const item = items[index];
  const [peek, setPeek] = useState<Peek | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!item) return;
    let live = true;
    setPeek(null);
    setFailed(false);
    loadPeek(item.path, true).then(
      (p) => live && setPeek(p),
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [item]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || e.key === ' ') {
        e.preventDefault();
        onClose();
      } else if (e.key === 'ArrowRight' && index < items.length - 1) onIndex(index + 1);
      else if (e.key === 'ArrowLeft' && index > 0) onIndex(index - 1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [index, items.length, onClose, onIndex]);

  if (!item) return null;
  const q = encodeURIComponent(item.path);
  const ext = extOf(item.name);

  return (
    <div className="backdrop look" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="lookbox" role="dialog" aria-label={`Preview of ${item.name}`}>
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
          {!item.isDir && (
            <>
              <button className="ghost icon-text" onClick={() => onDownload(item)}>
                <I.download size={18} /> Download
              </button>
              <button className="ghost icon-text" onClick={() => onOpenTab(item)}>
                <I.external size={18} /> Open
              </button>
            </>
          )}
          <button className="icon-btn big" aria-label="Close preview" onClick={onClose}>
            <I.close size={22} />
          </button>
        </div>
        <div className="look-body">
          {items.length > 1 && index > 0 && (
            <button className="look-nav left" aria-label="Previous file" onClick={() => onIndex(index - 1)}>
              <span style={{ transform: 'rotate(180deg)', display: 'inline-flex' }}>
                <I.chevron size={26} />
              </span>
            </button>
          )}
          {failed && <div className="muted">Could not load a preview.</div>}
          {!failed && !peek && <div className="muted">Loading…</div>}
          {peek?.kind === 'text' && (
            <pre className="look-text" tabIndex={0}>
              {peek.text}
              {peek.truncated ? '\n\n… (showing the beginning of this file)' : ''}
            </pre>
          )}
          {peek?.kind === 'image' && isRasterName(item.name) && <img className="look-img" alt={item.name} src={`/api/image?path=${q}`} />}
          {peek?.kind === 'video' && isVideoName(item.name) && <video className="look-video" controls autoPlay={false} src={`/api/media?path=${q}`} />}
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
          {peek && ['pdf', 'other'].includes(peek.kind) && (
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
            <button className="look-nav right" aria-label="Next file" onClick={() => onIndex(index + 1)}>
              <I.chevron size={26} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
