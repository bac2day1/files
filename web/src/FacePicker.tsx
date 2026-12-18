import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { api, baseOf } from './api';
import { ZoomFrame } from './ImageDetails';

type Point = { x: number; y: number };
const clamp = (value: number) => Math.max(0, Math.min(1, value));

/** Options for choosing a person. The most recently tagged people sit in their own group on top. */
export function PersonOptions({ people, recent = [], skip }: { people: { id: string; name: string }[]; recent?: string[]; skip?: string | null }) {
  const choices = people.filter((p) => p.id !== skip);
  const top = choices.filter((p) => recent.includes(p.id)).sort((a, b) => a.name.localeCompare(b.name));
  const option = (p: { id: string; name: string }) => <option key={p.id} value={p.id}>{p.name}</option>;
  if (!top.length) return <>{choices.map(option)}</>;
  return <>
    <optgroup label="Recent">{top.map(option)}</optgroup>
    <optgroup label="Everyone else">{choices.filter((p) => !top.includes(p)).map(option)}</optgroup>
  </>;
}

export function FacePicker({ path, rev, people, recent, close, saved }: {
  path: string; rev: string; people: { id: string; name: string }[]; recent?: string[];
  close: () => void; saved: (message: string, more: boolean) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const tap = useRef<Point | null>(null);
  const drag = useRef<Point | null>(null);
  const [aspect, setAspect] = useState(0);
  const [center, setCenter] = useState<Point>();
  const [size, setSize] = useState(16);
  const [chosen, setChosen] = useState('');
  const person = people.length ? chosen : 'new';
  const [name, setName] = useState('');
  const [added, setAdded] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const radius = size / 200 / Math.max(1, aspect);

  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);

  const point = (e: PointerEvent) => {
    const box = image.current!.getBoundingClientRect();
    return { x: (e.clientX - box.left) / box.width, y: (e.clientY - box.top) / box.height };
  };
  const nudge = (e: KeyboardEvent) => {
    if (busy || !aspect) return;
    const { x, y } = center ?? { x: 0.5, y: 0.5 };
    const step = radius * (e.shiftKey ? 0.5 : 0.08);
    if (e.key === 'ArrowLeft') setCenter({ x: clamp(x - step), y });
    else if (e.key === 'ArrowRight') setCenter({ x: clamp(x + step), y });
    else if (e.key === 'ArrowUp') setCenter({ x, y: clamp(y - step * aspect) });
    else if (e.key === 'ArrowDown') setCenter({ x, y: clamp(y + step * aspect) });
    else if (e.key === 'Enter' || e.key === ' ') setCenter({ x, y });
    else return;
    e.preventDefault();
  };
  const save = async (more: boolean) => {
    if (!center || !person || busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await api<{ suggestions: boolean }>('POST', '/api/photos/people', {
        action: 'mark', path, rev, mark: { ...center, radius }, ...(person === 'new' ? { name } : { person }),
      });
      const label = person === 'new' ? name.trim() : people.find((p) => p.id === person)?.name;
      const message = result.suggestions ? `${label} added. This face can help with local suggestions.`
        : `${label} added to this photo only. No clear face found for suggestions.`;
      saved(message, more);
      if (more) {
        // Start a fresh tag: clear the circle and the choice, keep the circle size and the photo.
        setCenter(undefined);
        setChosen('');
        setName('');
        setAdded(message);
        setBusy(false);
        image.current?.focus({ preventScroll: true });
      }
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };
  return <dialog className="face-picker" ref={dialog} aria-label="Add person"
    onKeyDown={(e) => e.stopPropagation()} onCancel={(e) => { e.preventDefault(); if (!busy) close(); }}
    onTouchStart={(e) => e.stopPropagation()} onTouchEnd={(e) => e.stopPropagation()}>
    <header><strong>Add person</strong><span className="muted">{baseOf(path)}</span></header>
    <p>Tap a face, then drag the circle or use the arrow keys to adjust it.</p>
    <div className="mark-bounds" onPointerDown={(e) => {
      tap.current = e.target === image.current && e.button === 0 ? { x: e.clientX, y: e.clientY } : null;
    }} onPointerUp={(e) => {
      const start = tap.current;
      tap.current = null;
      if (!start || busy || !aspect || Math.hypot(start.x - e.clientX, start.y - e.clientY) > 5) return;
      const { x, y } = point(e);
      setCenter({ x: clamp(x), y: clamp(y) });
    }}>
      <ZoomFrame className="mark-frame">
        <div className="mark-photo" style={aspect ? { aspectRatio: aspect, width: `min(100%, ${aspect * 100}cqh)` } : { height: '100%' }}>
          <img ref={image} alt="Place face circle" role="button" tabIndex={0} draggable={false} onKeyDown={nudge}
            src={`/api/image?path=${encodeURIComponent(path)}&v=${encodeURIComponent(rev)}`}
            onLoad={({ currentTarget }) => setAspect(currentTarget.naturalWidth / currentTarget.naturalHeight)}
            onError={() => setError('Could not load the photo. Reopen it and try again.')} />
          {center && <div className="mark-layer">
            <button type="button" tabIndex={-1} aria-label="Drag face circle" disabled={busy}
              style={{ left: `${center.x * 100}%`, top: `${center.y * 100}%`, width: `${radius * 200}%` }}
              onPointerDown={(e) => {
                if (e.button !== 0) return;
                const p = point(e);
                drag.current = { x: p.x - center.x, y: p.y - center.y };
                e.currentTarget.setPointerCapture(e.pointerId);
              }}
              onPointerMove={(e) => {
                if (!drag.current || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
                const p = point(e);
                setCenter({ x: clamp(p.x - drag.current.x), y: clamp(p.y - drag.current.y) });
              }}
              onLostPointerCapture={() => { drag.current = null; image.current?.focus({ preventScroll: true }); }}>
              <svg viewBox="0 0 100 100" fill="none" aria-hidden="true">
                <circle cx="50" cy="50" r="50" vectorEffect="non-scaling-stroke" stroke="#1677ef" strokeWidth="5" />
                <circle cx="50" cy="50" r="50" vectorEffect="non-scaling-stroke" stroke="white" strokeWidth="2" />
              </svg>
            </button>
          </div>}
        </div>
      </ZoomFrame>
    </div>
    <form onSubmit={(e) => { e.preventDefault(); void save(false); }}>
      <fieldset disabled={busy}>
        <label>Circle size<input type="range" min="2" max="100" value={size}
          onChange={(e) => setSize(e.currentTarget.valueAsNumber)} /></label>
        {people.length > 0 && <select aria-label="Who is this?" required value={person} onChange={(e) => setChosen(e.target.value)}>
          <option value="" disabled>Who is this?</option>
          <option value="new">+ New person</option>
          <PersonOptions people={people} recent={recent} />
        </select>}
        {person === 'new' && <input aria-label="New person's name" required maxLength={80} placeholder="New person's name"
          value={name} onChange={(e) => setName(e.target.value)} />}
      </fieldset>
      {added && !error && <div className="muted" role="status">{added}</div>}
      {error && <div className="error" role="alert">{error}</div>}
      <div className="modal-actions">
        <button className="ghost" type="button" disabled={busy} onClick={close}>{added ? 'Done' : 'Cancel'}</button>
        <button className="ghost" type="button" disabled={busy || !center || !person || (person === 'new' && !name.trim())} onClick={() => void save(true)}>
          Tag more
        </button>
        <button className="primary" disabled={busy || !center || !person || (person === 'new' && !name.trim())}>
          {busy ? 'Saving…' : 'Save person'}
        </button>
      </div>
    </form>
  </dialog>;
}
