import { useEffect, useRef, useState, type ReactNode } from 'react';
import { api, baseOf, formatAgo, formatSize, formatWhen, type Peek } from './api';
import { downloadFile } from './actions';
import { ConfirmModal } from './Dialogs';
import { DevelopingLight, EnhanceSection, EnhanceStatus, type Dimensions, type Enhancer } from './Enhance';
import { pictureTitle, isRasterName } from './fileTypes';
import { FileTile, I } from './Icons';
import { ImageDetails, ZoomFrame } from './ImageDetails';
import type { LookItem } from './Peek';
import { PhotoPeople } from './People';
import { CURRENT, useVersions, versionEntries, versionUrl, type VersionEntry } from './versions';

export type Section = 'details' | 'people' | 'versions' | 'enhance';

/** Versions whose comparison has already been shown once, so flipping back to a photo does not reopen it. */
const shown = new Set<string>();

function Stage({ before, after, beforeTag, afterTag, name, processing, stage, onSize, children }: {
  before: string; after?: string; beforeTag: string; afterTag: string; name: string;
  processing: boolean; stage?: string; onSize: (size: Dimensions) => void; children?: ReactNode;
}) {
  const [split, setSplit] = useState(50);
  const [ratio, setRatio] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState('');
  const comparing = after && loaded && !processing;
  return (
    <div className="pf-bounds">
      <ZoomFrame className="pf-stage pf-frame checker" style={ratio ? { aspectRatio: ratio, width: `min(100%, ${ratio * 100}cqh)` } : { height: '100%' }}>
        <img src={before} alt={after ? `${beforeTag}: ${name}` : name} onLoad={({ currentTarget: img }) => {
          setRatio(img.naturalWidth / img.naturalHeight);
          onSize({ width: img.naturalWidth, height: img.naturalHeight });
        }} onError={() => setFailed('This version could not be shown')} />
        {processing && <DevelopingLight src={before} />}
        {after && !processing && (
          <div className="pf-after checker" style={{ clipPath: `inset(0 0 0 ${comparing ? split : 100}%)` }}>
            <img src={after} alt={`${afterTag}: ${name}`} onLoad={() => setLoaded(true)} onError={() => setFailed('This version could not be shown')} />
          </div>
        )}
        {comparing && (
          <>
            {split > 25 && <span className="pf-tag">{beforeTag}</span>}
            {split < 75 && <span className="pf-tag right">{afterTag}</span>}
            <input type="range" min="0" max="100" value={split} aria-label={`Compare ${beforeTag} and ${afterTag}`}
              style={{ clipPath: `inset(0 calc(${100 - split}% - var(--grip)) 0 calc(${split}% - var(--grip)))` }}
              aria-valuetext={`${split}% ${beforeTag}, ${100 - split}% ${afterTag}`} onChange={(e) => setSplit(e.currentTarget.valueAsNumber)} />
            <span className="pf-divider" style={{ left: `${split}%` }}><span><I.chevron size={16} /><I.chevron size={16} /></span></span>
          </>
        )}
        {children}
        {processing && !failed && <span className="pf-tag pf-enhancing" aria-hidden="true"><I.magic size={16} />{stage ?? 'Enhancing…'}</span>}
        {failed && <span className="pf-tag" role="alert">{failed}</span>}
      </ZoomFrame>
    </div>
  );
}

function Fold({ id, title, section, setSection, children }: {
  id: Section; title: string; section: Section | null; setSection: (fn: (s: Section | null) => Section | null) => void; children?: ReactNode;
}) {
  const open = section === id;
  return <details className="image-info" open={open} onToggle={(e) => {
    const now = e.currentTarget.open;
    setSection((s) => now ? id : s === id ? null : s);
  }}>
    <summary>{title}</summary>
    {open && children}
  </details>;
}

/** The files open in this viewer, in a column on the left. Files being enhanced together show how far along they are. */
function FileColumn({ items, index, batch, e, onIndex }: { items: LookItem[]; index: number; batch: LookItem[]; e: Enhancer; onIndex: (i: number) => void }) {
  const on = useRef<HTMLButtonElement>(null);
  useEffect(() => { on.current?.scrollIntoView({ block: 'nearest' }); }, [index]);
  return (
    <nav className="photo-files" aria-label="Files in this preview">
      <ul>
        {items.map((it, i) => {
          const at = batch.findIndex((b) => b.path === it.path);
          const row = at >= 0 && batch.length > 1 ? e.rows[at] : undefined;
          const label = row ? e.status(row) : '';
          return <li key={it.path}>
            <button ref={i === index ? on : undefined} aria-current={i === index} title={label ? `${it.name} · ${label}` : it.name} onClick={() => onIndex(i)}>
              <span className="pfile-thumb">
                {isRasterName(it.name) && !it.isDir
                  ? <img src={`/api/image?path=${encodeURIComponent(it.path)}&thumb=1&v=${row?.saved?.previous ?? 0}`} loading="lazy" alt="" />
                  : <FileTile name={it.name} isDir={it.isDir} size={28} />}
                {it.path === e.work?.path && <DevelopingLight src={`/api/image?path=${encodeURIComponent(it.path)}&thumb=1`} />}
                {label && <i className={`dot ${label === 'Saved' ? 'ok' : label === 'Processing' ? 'busy' : /fail|size|model/i.test(label) ? 'bad' : ''}`} aria-hidden="true" />}
              </span>
              <span className="pfile-name">{it.name}</span>
            </button>
          </li>;
        })}
      </ul>
    </nav>
  );
}

export function PhotoViewer({ item, items, index, peek, stale, e, batch, section, setSection, sidebar, following, onFollow, onIndex, onChanged, onHistory }: {
  item: LookItem;
  items: LookItem[];
  index: number;
  peek: Peek;
  /** The details above still belong to the previous photo; the next ones are on their way. */
  stale?: boolean;
  e: Enhancer;
  /** The photos open together for enhancing. */
  batch: LookItem[];
  section: Section | null;
  setSection: (fn: (s: Section | null) => Section | null) => void;
  sidebar: boolean;
  following: boolean;
  onFollow: () => void;
  onIndex: (i: number) => void;
  onChanged: () => void;
  onHistory: () => void;
}) {
  const path = item.path;
  const { history, error, reload } = useVersions(path);
  const entries = history ? versionEntries(history) : [];
  const [picked, setPicked] = useState(CURRENT);
  const [compare, setCompare] = useState(false);
  const [faces, setFaces] = useState(true);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [askDelete, setAskDelete] = useState<VersionEntry | null>(null);
  const [askRestore, setAskRestore] = useState<VersionEntry | null>(null);
  // Per-photo choices start over when you move to another photo, without rebuilding the whole viewer.
  const [shownPath, setShownPath] = useState(path);
  if (shownPath !== path) {
    setShownPath(path);
    setPicked(CURRENT);
    setCompare(false);
    setFaces(true);
    setBusy(false);
    setProblem('');
    setAskDelete(null);
  }
  const mtime = history?.current.mtime ?? peek.mtime;
  const pos = Math.max(0, entries.findIndex((v) => v.key === picked));
  const chosen = entries[pos];
  const current = entries.at(-1);
  const oldest = history?.versions.at(-1)?.id;
  const saved = e.saved;
  const url = (key: string, thumb = false) => versionUrl(path, key, mtime, thumb);

  useEffect(() => {
    if (history && !history.versions.some((v) => v.id === picked) && picked !== CURRENT) setPicked(CURRENT);
  }, [history, picked]);
  // Show what the enhancement changed, right when it finishes.
  const finished = saved?.previous;
  useEffect(() => {
    if (!finished || shown.has(finished)) return;
    shown.add(finished);
    setPicked(CURRENT);
    setCompare(true);
    void reload();
  }, [finished, reload]);

  const step = (by: number) => {
    const next = entries[Math.max(0, Math.min(entries.length - 1, pos + by))];
    if (next) setPicked(next.key);
  };
  const stepRef = useRef(step);
  stepRef.current = step;
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      const t = ev.target as HTMLElement;
      if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement || t.isContentEditable) return;
      if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
      if (ev.key === '[') stepRef.current(-1);
      else if (ev.key === ']') stepRef.current(1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const older = entries.length > 1 && chosen && chosen.key === CURRENT ? entries.at(-2) : chosen;
  const comparing = compare && entries.length > 1 && !!older && !!current;
  const tag = (v?: VersionEntry) => v ? `v${v.no}` : '';
  const drifted = saved?.faces?.drifted ?? [];

  const restore = async (v: VersionEntry) => {
    setBusy(true);
    setAskRestore(null);
    setProblem('');
    try {
      const result = await api<{ path: string }>('POST', '/api/versions/restore', { path, id: v.key });
      if (result.path !== path) e.move(path, result.path);
      onChanged();
      setPicked(CURRENT);
      void reload();
    } catch (err) {
      setProblem((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const remove = async (v: VersionEntry) => {
    setAskDelete(null);
    try {
      await api('DELETE', `/api/versions?path=${encodeURIComponent(path)}&id=${v.key}`);
      await reload();
    } catch (err) {
      setProblem((err as Error).message);
    }
  };

  return (
    <div className="photo-view">
      {items.length > 1 && <FileColumn items={items} index={index} batch={batch} e={e} onIndex={onIndex} />}
      <div className="photo-main">
        <EnhanceStatus e={e} following={following} onFollow={onFollow} onGo={(p) => {
          const i = items.findIndex((it) => it.path === p);
          if (i >= 0) onIndex(i);
        }} />
        {stale ? <div className="photo-stage-wait" aria-hidden="true" /> : <Stage key={`${path}:${chosen?.key}:${comparing}:${mtime}`} name={pictureTitle(baseOf(path))}
          before={comparing && older ? url(older.key) : chosen ? url(chosen.key) : url(CURRENT)}
          after={comparing ? url(CURRENT) : undefined} beforeTag={tag(older)} afterTag={tag(current)}
          processing={e.running} stage={e.work?.stage}
          onSize={(size) => { if (!saved && (!chosen || chosen.key === CURRENT) && !comparing) e.update(path, { dimensions: size }); }}>
          {faces && drifted.length > 0 && chosen?.key === CURRENT && !e.running && (
            <div className="pf-faces" aria-hidden="true">
              {drifted.map((d, i) => <span key={i} className={`pf-face ${d.kind}`} title={d.kind === 'missing' ? 'Face missing' : d.kind === 'resized' ? 'Head size changed' : 'Face changed'}
                style={{ left: `${d.x * 100}%`, top: `${d.y * 100}%`, width: `${d.radius * 200}%` }} />)}
            </div>
          )}
        </Stage>}
        {!stale && (peek.animated || peek.converted) && <div className="pic-tags">
          {peek.animated && <span className="pic-tag">Animated</span>}
          {peek.converted && <span className="pic-tag">Converted preview</span>}
        </div>}
        {entries.length > 1 && (
          <div className="ver-strip" role="group" aria-label="Versions · press [ and ] to step through">
            <ul>
              {entries.map((v) => (
                <li key={v.key}>
                  <button aria-pressed={v.key === chosen?.key} title={`v${v.no} · ${v.label}`} onClick={() => setPicked(v.key)}>
                    <img src={url(v.key, true)} loading="lazy" alt="" />
                    <span className="hist-no">v{v.no}</span>
                    <small>{v.label}</small>
                  </button>
                </li>
              ))}
            </ul>
            <button className="ghost icon-btn" aria-pressed={comparing} aria-label="Compare with the current version" title="Compare with current"
              onClick={() => setCompare((c) => !c)}><I.compare size={20} /></button>
            {drifted.length > 0 && <button className="ghost icon-btn" aria-pressed={faces} aria-label="Show changed faces" title="Show changed faces"
              onClick={() => setFaces((f) => !f)}><I.users size={20} /></button>}
          </div>
        )}
      </div>
      {sidebar && (
        <aside className="photo-side" aria-label="Photo tools">
          <ImageDetails path={path} version={chosen && chosen.key !== CURRENT ? chosen.key : undefined} previous={chosen?.key === CURRENT ? saved?.previous : undefined}
            disabled={e.busy} onBusy={e.setEditing} open={section === 'details'}
            onToggle={(now) => setSection((s) => now ? 'details' : s === 'details' ? null : s)} />
          <PhotoPeople path={path} open={section === 'people'} onToggle={(now) => setSection((s) => now ? 'people' : s === 'people' ? null : s)} />
          <Fold id="versions" title={`Versions${entries.length > 1 ? ` · ${entries.length}` : ''}`} section={section} setSection={setSection}>
            <div className="ver-body">
              {error && <span className="error" role="alert">{error}</span>}
              {!history && !error && <span className="muted">Loading…</span>}
              {history && entries.length === 1 && <p className="muted tiny">No earlier versions yet.</p>}
              <ul className="ver-list" role="listbox" aria-label="Versions">
                {[...entries].reverse().map((v) => (
                  <li key={v.key}>
                    <button className={`ver-item${v.key === chosen?.key ? ' on' : ''}`} role="option" aria-selected={v.key === chosen?.key} onClick={() => setPicked(v.key)}>
                      <span className="ver-thumb"><img src={url(v.key, true)} loading="lazy" alt="" /></span>
                      <span className="hist-no">v{v.no}</span>
                      <span className="ver-text">
                        <strong>{v.label}</strong>
                        <small className="muted">{v.note && `${v.note} · `}{formatSize(v.size)} · {v.version ? formatWhen(v.savedAt!) : formatAgo(history!.current.mtime)}</small>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
              {chosen && (
                <div className="ver-actions">
                  {chosen.key === CURRENT
                    ? <span className="muted">Current version</span>
                    : <button className="primary small" disabled={busy} onClick={() => setAskRestore(chosen)}
                      title="Go back to this version. Everything newer is deleted."><I.restore size={16} />Go back to v{chosen.no}</button>}
                  {chosen.key === CURRENT
                    ? <button className="ghost icon-btn" aria-label="Download this version" title="Download" onClick={() => downloadFile(path)}><I.download size={18} /></button>
                    : <a className="btn ghost icon-btn" aria-label="Download this version" title="Download" href={`/api/versions/download?path=${encodeURIComponent(path)}&id=${chosen.key}`}><I.download size={18} /></a>}
                  <button className="ghost icon-btn" aria-label="Open full history" title="Full history" onClick={onHistory}><I.history size={18} /></button>
                  {chosen.key !== CURRENT && <button className="ghost icon-btn" aria-label="Delete this version" title="Delete this version" onClick={() => setAskDelete(chosen)}><I.trash size={18} /></button>}
                </div>
              )}
              {problem && <span className="error" role="alert">{problem}</span>}
            </div>
          </Fold>
          <Fold id="enhance" title="Enhance" section={section} setSection={setSection}>
            <div className="pf-body"><EnhanceSection e={e} reference={oldest} /></div>
          </Fold>
        </aside>
      )}
      {askRestore && (
        <ConfirmModal title={`Go back to v${askRestore.no}?`} confirm={`Go back to v${askRestore.no}`} danger onConfirm={() => void restore(askRestore)} onClose={() => setAskRestore(null)}>
          v{askRestore.no} becomes the current photo. {entries.filter((v) => v.no > askRestore.no).length === 1 ? 'The newer version is' : `The ${entries.filter((v) => v.no > askRestore.no).length} newer versions are`} deleted for good.
        </ConfirmModal>
      )}
      {askDelete && (
        <ConfirmModal title="Delete this version?" confirm="Delete version" danger onConfirm={() => void remove(askDelete)} onClose={() => setAskDelete(null)}>
          It will be gone for good. The current photo isn’t affected.
        </ConfirmModal>
      )}
    </div>
  );
}
