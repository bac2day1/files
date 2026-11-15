import { useEffect, useRef, useState } from 'react';
import { FileTile } from './Icons';
import { isRasterName, isVideoName, typeOf } from './fileTypes';

/**
 * The picture beside a file name. Photos and videos get a square preview of themselves (cropped to fill, same footprint as the normal icon);
 * everything else keeps its coloured icon. The icon also stays underneath until the preview has loaded, so rows never jump or flash empty.
 */
export function EntryTile({ path, name, isDir, mtime, size = 44 }: { path: string; name: string; isDir: boolean; mtime: number; size?: number }) {
  const video = !isDir && isVideoName(name);
  const picture = !isDir && isRasterName(name);
  const box = useRef<HTMLSpanElement>(null);
  const [near, setNear] = useState(false);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const el = box.current;
    if (!el || (!video && !picture) || near) return;
    if (typeof IntersectionObserver === 'undefined') return setNear(true);
    const io = new IntersectionObserver((hits) => hits.some((h) => h.isIntersecting) && (setNear(true), io.disconnect()), { rootMargin: '200px' });
    io.observe(el);
    return () => io.disconnect();
  }, [video, picture, near]);

  if (!video && !picture) return <FileTile name={name} isDir={isDir} size={size} />;

  const q = encodeURIComponent(path);
  const label = typeOf(name, false).label;
  return (
    <span ref={box} className={`thumb${ready ? ' ready' : ''}`} style={{ width: size, height: size }} role="img" aria-label={label} title={label}>
      <FileTile name={name} size={size} />
      {near &&
        !failed &&
        (video ? (
          <video src={`/api/media?path=${q}#t=0.1`} muted playsInline preload="metadata" tabIndex={-1} onLoadedData={() => setReady(true)} onError={() => setFailed(true)} />
        ) : (
          <img src={`/api/image?path=${q}&v=${Math.round(mtime)}`} alt="" loading="lazy" decoding="async" draggable={false} onLoad={() => setReady(true)} onError={() => setFailed(true)} />
        ))}
      {video && ready && (
        <span className="thumb-play" aria-hidden="true">
          <svg width="10" height="10" viewBox="0 0 10 10">
            <path d="M2 1v8l7-4-7-4Z" fill="currentColor" />
          </svg>
        </span>
      )}
    </span>
  );
}
