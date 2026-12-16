import { useEffect, useRef, useState } from 'react';
import { FileTile } from './Icons';
import { HTML_PREVIEW_BYTES, isHtmlName, isRasterName, isSvgName, isVideoName, typeOf } from './fileTypes';

const PAGE_W = 1100;
const PAGE_H = 720;

/**
 * The picture beside a file name. Photos, videos, and HTML pages get a square preview of themselves (cropped to fill, same footprint as the normal icon);
 * everything else keeps its coloured icon. The icon also stays underneath until the preview has loaded, so rows never jump or flash empty.
 */
export function EntryTile({ path, name, isDir, mtime, fileSize, size = 44 }: { path: string; name: string; isDir: boolean; mtime: number; fileSize?: number; size?: number }) {
  const video = !isDir && isVideoName(name);
  const picture = !isDir && isRasterName(name);
  const page = !isDir && isHtmlName(name) && (fileSize === undefined || fileSize <= HTML_PREVIEW_BYTES);
  const hasThumb = video || picture || page;
  const box = useRef<HTMLSpanElement>(null);
  const [near, setNear] = useState(false);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [videoFallback, setVideoFallback] = useState(false);

  useEffect(() => {
    setReady(false);
    setFailed(false);
    setVideoFallback(false);
  }, [path, mtime]);

  useEffect(() => {
    const el = box.current;
    if (!el || !hasThumb || near) return;
    if (typeof IntersectionObserver === 'undefined') return setNear(true);
    const io = new IntersectionObserver((hits) => hits.some((h) => h.isIntersecting) && (setNear(true), io.disconnect()), { rootMargin: '200px' });
    io.observe(el);
    return () => io.disconnect();
  }, [hasThumb, near]);

  if (!hasThumb) return <FileTile name={name} isDir={isDir} size={size} />;

  const q = encodeURIComponent(path);
  const v = Math.round(mtime);
  const label = typeOf(name, false).label;
  const pageScale = size / PAGE_H;
  return (
    <span ref={box} className={`thumb${ready ? ' ready' : ''}`} style={{ width: size, height: size }} role="img" aria-label={label} title={label}>
      <FileTile name={name} size={size} />
      {near &&
        !failed &&
        (video ? (
          videoFallback ? (
            <video src={`/api/media?path=${q}#t=0.1`} muted playsInline preload="metadata" tabIndex={-1} onLoadedData={() => setReady(true)} onError={() => setFailed(true)} />
          ) : (
            <img src={`/api/image?path=${q}&v=${v}&thumb=1`} alt="" loading="lazy" decoding="async" draggable={false} onLoad={() => setReady(true)} onError={() => setVideoFallback(true)} />
          )
        ) : page ? (
          <iframe
            sandbox="allow-scripts"
            allow=""
            loading="lazy"
            tabIndex={-1}
            aria-hidden="true"
            src={`/api/html?path=${q}&v=${v}`}
            style={{ left: (size - PAGE_W * pageScale) / 2, transform: `scale(${pageScale})` }}
            onLoad={() => setReady(true)}
            onError={() => setFailed(true)}
          />
        ) : (
          <img
            src={`/api/image?path=${q}&v=${v}${isSvgName(name) ? '' : '&thumb=1'}`}
            alt=""
            loading="lazy"
            decoding="async"
            draggable={false}
            onLoad={() => setReady(true)}
            onError={() => setFailed(true)}
          />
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
