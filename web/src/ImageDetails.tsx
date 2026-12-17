import { lazy, Suspense, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { api } from './api';

const PhotoMap = lazy(() => import('./PhotoMap'));
const levels = [50, 75, 100, 125, 150, 200, 300, 400, 600, 800];
const fit = levels.indexOf(100);
const clamp = (v: number, max: number) => Math.max(-max, Math.min(max, v));
type View = { level: number; x: number; y: number };

function zoomAt(view: View, next: number, x = 0, y = 0): View {
  const level = Math.max(0, Math.min(levels.length - 1, next));
  const factor = levels[level]! / levels[view.level]!;
  const range = Math.abs(levels[level]! - 100) / 2;
  // Scale the distance from the pointer to the image center, not the pointer itself.
  return { level, x: clamp(x + (view.x - x) * factor, range), y: clamp(y + (view.y - y) * factor, range) };
}

/** Only the pixels move. In comparison mode both layers use the same transform under a fixed divider. */
export function ZoomFrame({ className, style, children }: { className: string; style?: CSSProperties; children: ReactNode }) {
  const [pan, setPan] = useState<View>({ level: fit, x: 0, y: 0 });
  const { level } = pan;
  const viewport = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number } | null>(null);
  const scale = levels[level]! / 100;
  const limit = Math.max(0, (scale - 1) * 50);
  const zoom = (next: number) => setPan((view) => zoomAt(view, next));
  useEffect(() => {
    const el = viewport.current!;
    let delta = 0, last = 0;
    const wheel = (e: WheelEvent) => {
      if (!e.deltaY || e.ctrlKey || e.metaKey || (e.target as Element).closest('.zoom-tools')) return;
      const img = el.querySelector('img');
      if (!img?.naturalWidth || !img.clientWidth || !img.clientHeight) return;
      e.preventDefault();
      if (e.timeStamp - last > 180 || delta * e.deltaY < 0) delta = 0;
      last = e.timeStamp;
      delta += e.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? e.deltaY : Math.sign(e.deltaY) * 40;
      if (Math.abs(delta) < 40) return;
      const step = -Math.sign(delta);
      delta = 0;
      const rect = el.getBoundingClientRect();
      const x = ((e.clientX - rect.left) / rect.width - 0.5) * 100 * el.clientWidth / img.clientWidth;
      const y = ((e.clientY - rect.top) / rect.height - 0.5) * 100 * el.clientHeight / img.clientHeight;
      setPan((view) => zoomAt(view, view.level + step, x, y));
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, []);
  const frame = { ...style, '--zoom': `translate(${pan.x}%, ${pan.y}%) scale(${scale})` };
  return (
    <div ref={viewport} className={`zoom-frame ${className}${limit ? ' panning' : ''}`} style={frame}
      onPointerDown={(e) => {
        if (!limit || e.button !== 0 || (e.target as Element).closest('button,input,.zoom-tools')) return;
        const el = e.currentTarget;
        el.setPointerCapture(e.pointerId);
        drag.current = { x: e.clientX - pan.x * el.clientWidth / 100, y: e.clientY - pan.y * el.clientHeight / 100 };
      }}
      onPointerMove={(e) => {
        const start = drag.current;
        if (!start || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
        setPan({ level, x: clamp((e.clientX - start.x) * 100 / e.currentTarget.clientWidth, limit),
          y: clamp((e.clientY - start.y) * 100 / e.currentTarget.clientHeight, limit) });
      }}
      onLostPointerCapture={() => { drag.current = null; }}
      onTouchStart={(e) => { if (limit) e.stopPropagation(); }}
      onTouchEnd={(e) => { if (limit) e.stopPropagation(); }}>
      {children}
      <div className="zoom-tools" role="group" aria-label="Image zoom">
        <button aria-label="Zoom out" disabled={level === 0} onClick={() => zoom(level - 1)}>−</button>
        <button title="Fit to view" aria-label="Fit to view" onClick={() => zoom(fit)}>{levels[level]}%</button>
        <button aria-label="Zoom in" disabled={level === levels.length - 1} onClick={() => zoom(level + 1)}>+</button>
      </div>
    </div>
  );
}

type MetadataResult = { details?: Record<string, string>; error?: string };

function useMetadata(query?: string) {
  const [data, setData] = useState<MetadataResult>({});
  useEffect(() => {
    if (!query) return;
    let live = true;
    api<Record<string, string>>('GET', `/api/photos/metadata?${query}`).then(
      (details) => { if (live) setData({ details }); },
      (err: Error) => { if (live) setData({ error: err.message }); },
    );
    return () => { live = false; };
  }, [query]);
  return data;
}

function Metadata({ details, error, editable }: MetadataResult & { editable?: boolean }) {
  if (error) return <span role="alert" className="error">{error}</span>;
  if (!details) return <span className="muted">Reading details…</span>;
  return <>
    {!Object.keys(details).some((key) => key !== 'Pixels') && <small className="muted">No camera or location details found.</small>}
    <dl>{Object.entries(details).map(([key, value]) => editable && key === 'Keywords' ? null : <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}</dl>
    {details.GPS && <small className="muted">GPS travels with the file when shared.</small>}
  </>;
}

function ImageData({ query, result, editable }: { query: string; result?: string; editable: boolean }) {
  const original = useMetadata(query);
  const edited = useMetadata(result);
  const gps = original.details?.GPS ?? edited.details?.GPS;
  return <div className="image-data">
    <div>{result && <strong>Original</strong>}<Metadata {...original} editable={editable && !result} /></div>
    {result && <div><strong>Saved</strong><Metadata {...edited} editable={editable} /></div>}
    {gps && <Suspense fallback={<small role="status">Loading map…</small>}><PhotoMap gps={gps} /></Suspense>}
  </div>;
}

type TagState = { rev: string; tags: string[] };
export type Fold = { open?: boolean; onToggle?: (open: boolean) => void };
type DetailsProps = { path: string; previous?: string; version?: string; group?: string; disabled?: boolean; onBusy?: (busy: boolean) => void };

function TagEditor({ path, disabled, onBusy }: DetailsProps) {
  const [data, setData] = useState<TagState>();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    api<TagState>('GET', `/api/photos/tags?path=${encodeURIComponent(path)}`).then(
      (result) => { if (live) setData(result); },
      (err: Error) => { if (live) setError(err.message); },
    );
    return () => { live = false; };
  }, [path]);
  const save = async (tags: string[]) => {
    if (busy || !data) return;
    setError('');
    setBusy(true);
    onBusy?.(true);
    try {
      setData(await api<TagState>('PUT', '/api/photos/tags', { path, rev: data.rev, tags }));
      setText('');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
      onBusy?.(false);
    }
  };
  const added = text.split(',').map((t) => t.trim()).filter((t) => t && !data?.tags.includes(t));
  return <fieldset className="photo-tags" disabled={busy || disabled || !data}>
    <legend>Tags</legend>
    {data && <>
      <div className="tag-chips">{data.tags.map((tag) => (
        <button key={tag} aria-label={`Remove tag ${tag}`} onClick={() => void save(data.tags.filter((s) => s !== tag))}>{tag} ×</button>
      ))}</div>
      <form onSubmit={(e) => { e.preventDefault(); if (added.length) void save([...data.tags, ...added]); }}>
        <input aria-label="Add tags" value={text} placeholder="Separate tags with commas" onChange={(e) => setText(e.target.value)} />
        <button className="ghost small" disabled={!added.length}>Add</button>
      </form>
      <small className="muted" role="status">{busy ? 'Saving…' : 'Saved in the file · Visible when shared'}</small>
    </>}
    {error && <span role="alert" className="error">{error}</span>}
  </fieldset>;
}

/** A section that manages its own folding, or is folded from outside when `open` is given. */
export function useFold({ open, onToggle }: Fold) {
  const [own, setOwn] = useState(false);
  const shown = open ?? own;
  return { shown, toggle: (next: boolean) => { setOwn(next); onToggle?.(next); } };
}

export function ImageDetails({ path, previous, version, group, disabled, onBusy, ...fold }: DetailsProps & Fold) {
  const { shown: open, toggle } = useFold(fold);
  const base = `path=${encodeURIComponent(path)}`;
  const original = previous ?? version;
  const query = original ? `${base}&version=${encodeURIComponent(original)}` : base;
  const result = previous ? base : undefined;
  const editable = !version && /\.(jpe?g|png|webp|avif|heic|heif|gif)$/i.test(path);
  return <details className="image-info" name={group} open={fold.open} onToggle={(e) => toggle(e.currentTarget.open)}>
    <summary>Image details</summary>
    {open && editable && <TagEditor key={`${path}:${previous ?? ''}`} path={path} disabled={disabled} onBusy={onBusy} />}
    {open && <ImageData key={`${query}:${result}`} query={query} result={result} editable={editable} />}
  </details>;
}
