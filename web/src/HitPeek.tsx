import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { formatAgo, formatSize, type Peek, type SearchHit } from './api';
import { matches, NO_HOVER } from './device';
import { excerptAround, needlesFor } from './excerpt';
import { isRasterName, isSvgName } from './fileTypes';
import { FileTile } from './Icons';
import { loadPeek } from './Peek';

interface Target {
  hit: SearchHit;
  x: number;
  y: number;
}

/** True for results that can show a bigger preview (text with the match marked, or a picture). */
export const canPeekHit = (h: SearchHit) => h.type === 'file' && (h.kind === 'text' || (h.kind === 'image' && isRasterName(h.name)));

/** Bigger hover preview for search results. It stays away from the row's buttons. */
export function useHitPeek(query: string) {
  const [target, setTarget] = useState<Target | null>(null);
  const timer = useRef(0);
  const pending = useRef<string | null>(null);

  const hide = useCallback(() => {
    window.clearTimeout(timer.current);
    pending.current = null;
    setTarget(null);
  }, []);

  const over = useCallback(
    (e: ReactMouseEvent, hit: SearchHit) => {
      if ((e.target as HTMLElement).closest('.row-actions')) return hide();
      if (matches(NO_HOVER) || !canPeekHit(hit) || pending.current === hit.path) return;
      window.clearTimeout(timer.current);
      pending.current = hit.path;
      setTarget(null);
      const x = e.clientX;
      const y = e.clientY;
      timer.current = window.setTimeout(() => setTarget({ hit, x, y }), 380);
    },
    [hide],
  );

  useEffect(() => () => window.clearTimeout(timer.current), []);
  // Clicking a result (or Back/Forward) closes the card and any card about to appear.
  useEffect(() => {
    window.addEventListener('pointerdown', hide, true);
    window.addEventListener('popstate', hide);
    return () => {
      window.removeEventListener('pointerdown', hide, true);
      window.removeEventListener('popstate', hide);
    };
  }, [hide]);
  useEffect(() => {
    if (!target) return;
    window.addEventListener('scroll', hide, true);
    window.addEventListener('keydown', hide);
    return () => {
      window.removeEventListener('scroll', hide, true);
      window.removeEventListener('keydown', hide);
    };
  }, [target, hide]);

  return { over, hide, card: target ? <HitCard target={target} query={query} /> : null };
}

const WIDTH = 560;

function HitCard({ target, query }: { target: Target; query: string }) {
  const { hit, x, y } = target;
  const isText = hit.kind === 'text';
  const [peek, setPeek] = useState<Peek | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    setPeek(null);
    setFailed(false);
    loadPeek(hit.path, isText).then(
      (p) => live && setPeek(p),
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [hit.path, isText]);

  const excerpt = useMemo(
    () => (peek?.kind === 'text' && peek.text !== undefined ? excerptAround(peek.text, needlesFor(hit.snippet, query)) : null),
    [peek, hit.snippet, query],
  );

  const width = Math.min(WIDTH, window.innerWidth - 24);
  const left = Math.min(Math.max(12, x + 18), window.innerWidth - width - 12);
  const flip = y > window.innerHeight * 0.5;
  const style = flip ? { left, bottom: window.innerHeight - y + 14, width } : { left, top: y + 18, width };
  const note = excerpt ? (excerpt.found ? 'Showing the first match' : hit.via === 'meaning' ? 'Matched by meaning · showing the start' : 'Showing the start of the file') : '';

  return (
    <div className="peek big" style={style} role="tooltip">
      <div className="peek-head">
        <FileTile name={hit.name} isDir={false} size={32} />
        <div>
          <strong>{hit.name}</strong>
          <div className="muted tiny">
            {peek ? `${formatSize(peek.size)} · ${formatAgo(peek.mtime)}${note ? ` · ${note}` : ''}` : failed ? 'No preview' : 'Loading…'}
          </div>
        </div>
      </div>
      {excerpt && (
        <pre className="peek-text hit-text">
          {excerpt.cutStart && <span className="peek-gap">…{'\n'}</span>}
          {excerpt.segs.map((s, i) =>
            s.m ? (
              <mark key={i} className={s.first ? 'first' : undefined}>
                {s.t}
              </mark>
            ) : (
              <span key={i}>{s.t}</span>
            ),
          )}
          {excerpt.cutEnd && <span className="peek-gap">{'\n'}…</span>}
        </pre>
      )}
      {peek?.kind === 'image' && (
        <img className={`peek-img hit-img${isSvgName(hit.name) ? ' svg' : ''}`} alt="" src={`/api/image?path=${encodeURIComponent(hit.path)}&v=${Math.round(peek.mtime)}`} />
      )}
    </div>
  );
}
