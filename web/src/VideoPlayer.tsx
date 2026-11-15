import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { I } from './Icons';

export const SPEEDS = [0.5, 1, 1.25, 1.5, 2];
const SPEED_KEY = 'tag-video-speed';
const VOLUME_KEY = 'tag-video-volume';

/** The offered speed closest to the given one. */
export function nearestSpeed(current: number): number {
  return SPEEDS.reduce((best, s) => (Math.abs(s - current) < Math.abs(best - current) ? s : best), SPEEDS[0]!);
}

/** Next slower or faster choice; stays put at either end. */
export function stepSpeed(current: number, dir: 1 | -1): number {
  const i = SPEEDS.indexOf(nearestSpeed(current));
  return SPEEDS[Math.min(SPEEDS.length - 1, Math.max(0, i + dir))]!;
}

export type SkipMark = { side: 'left' | 'right'; total: number };

/** Repeated skips in the same direction add up ("20 seconds"); switching direction starts over. */
export function accumulateSkip(prev: SkipMark | null, by: number): SkipMark {
  const side = by > 0 ? 'right' : 'left';
  return { side, total: (prev && prev.side === side ? prev.total : 0) + Math.abs(by) };
}

export function clockTime(s: number): string {
  if (!Number.isFinite(s) || s < 0) return '0:00';
  const t = Math.floor(s);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = String(t % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

function remembered(key: string, fallback: number, min: number, max: number): number {
  try {
    const n = Number(localStorage.getItem(key));
    if (localStorage.getItem(key) !== null && Number.isFinite(n) && n >= min && n <= max) return n;
  } catch {
    /* storage unavailable */
  }
  return fallback;
}

function remember(key: string, value: number) {
  try {
    localStorage.setItem(key, String(value));
  } catch {
    /* storage unavailable */
  }
}

const Play = () => (
  <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M8 5v14l11-7z" />
  </svg>
);
const Pause = () => (
  <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M6 5h4v14H6zM14 5h4v14h-4z" />
  </svg>
);
const Speaker = ({ muted }: { muted: boolean }) => (
  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5H4Z" fill="currentColor" />
    {muted ? <path d="m16 9.5 5 5m0-5-5 5" /> : <path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a8 8 0 0 1 0 11" />}
  </svg>
);
const Pip = () => (
  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="3" y="5" width="18" height="14" rx="2" />
    <rect x="12" y="11" width="7" height="5" rx="1" fill="currentColor" />
  </svg>
);
const Theater = ({ on }: { on: boolean }) => (
  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {on ? <rect x="7" y="8" width="10" height="8" rx="1.5" /> : <rect x="2.5" y="6" width="19" height="12" rx="1.5" />}
    {on && <path d="M3 3v4M3 3h4M21 3v4M21 3h-4M3 21v-4M3 21h4M21 21v-4M21 21h-4" />}
  </svg>
);
const Full = () => (
  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
  </svg>
);

function Tip({ children }: { children: ReactNode }) {
  return <span className="vp-tip">{children}</span>;
}

/** Where the pointer is along a bar of the given width, as a time clamped to the video, in half-second steps. */
export function scrubTime(offsetX: number, width: number, duration: number): number {
  if (!(width > 0) || !(duration > 0)) return 0;
  const f = Math.min(1, Math.max(0, offsetX / width));
  return Math.round(f * duration * 2) / 2;
}

/**
 * The small picture above the seek bar. It uses a second, silent copy of the video that only seeks (one jump at a time, always to the newest spot),
 * so the cost is a few range requests while the pointer moves. It is only created once someone actually hovers, and never on touch screens.
 */
function ScrubPreview({ src, hover, duration, width, shown }: { src: string; hover: { x: number; t: number }; duration: number; width: number; shown: boolean }) {
  const ref = useRef<HTMLVideoElement>(null);
  const want = useRef<number | null>(null);
  const [ready, setReady] = useState(false);
  const [ratio, setRatio] = useState(16 / 9);

  const go = useCallback(() => {
    const v = ref.current;
    if (!v || want.current === null || v.seeking || v.readyState < 1) return;
    v.currentTime = Math.min(want.current, Math.max(0, (v.duration || duration) - 0.05));
    want.current = null;
  }, [duration]);

  useEffect(() => {
    want.current = hover.t;
    go();
  }, [hover.t, go]);

  const half = 84;
  const left = Math.min(Math.max(hover.x, half), Math.max(half, width - half));
  return (
    <div className={`vp-scrub${shown ? ' shown' : ''}`} style={{ left }} aria-hidden="true">
      <video
        ref={ref}
        src={src}
        muted
        playsInline
        preload="metadata"
        tabIndex={-1}
        className={ready ? 'on' : ''}
        style={{ aspectRatio: ratio }}
        onLoadedMetadata={(e) => {
          if (e.currentTarget.videoWidth) setRatio(e.currentTarget.videoWidth / e.currentTarget.videoHeight);
          go();
        }}
        onSeeked={() => {
          setReady(true);
          go();
        }}
      />
      <span>{clockTime(hover.t)}</span>
    </div>
  );
}

function SeekBar({ src, time, duration, onSeek }: { src: string; time: number; duration: number; onSeek: (t: number) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<{ x: number; t: number } | null>(null);
  const [shown, setShown] = useState(false);
  const canHover = typeof window !== 'undefined' && window.matchMedia?.('(hover: hover)').matches;
  const width = box.current?.clientWidth ?? 0;

  return (
    <div
      className="vp-seekwrap"
      ref={box}
      onPointerMove={(e) => {
        if (!canHover || !duration || e.pointerType === 'touch') return;
        const r = e.currentTarget.getBoundingClientRect();
        const x = e.clientX - r.left;
        setShown(true);
        setHover({ x, t: scrubTime(x, r.width, duration) });
      }}
      onPointerLeave={() => setShown(false)}
    >
      {hover && <ScrubPreview src={src} hover={hover} duration={duration} width={width} shown={shown} />}
      <input
        className="vp-seek"
        type="range"
        min={0}
        max={duration || 0}
        step="any"
        value={Math.min(time, duration || 0)}
        aria-label="Seek"
        onChange={(e) => onSeek(Number(e.target.value))}
      />
    </div>
  );
}

export function VideoPlayer({
  src,
  theater,
  onTheater,
  onDownload,
}: {
  src: string;
  theater: boolean;
  onTheater: () => void;
  onDownload: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(() => remembered(VOLUME_KEY, 1, 0, 1));
  const [muted, setMuted] = useState(false);
  const [speed, setSpeed] = useState(() => nearestSpeed(remembered(SPEED_KEY, 1, 0.25, 4)));
  const [flash, setFlash] = useState('');
  const [full, setFull] = useState(false);
  const flashTimer = useRef<number>(0);
  const pulseTimer = useRef<number>(0);
  const [pulse, setPulse] = useState(false);
  const [skip, setSkip] = useState<(SkipMark & { n: number }) | null>(null);
  const skipTimer = useRef<number>(0);
  const canPip = typeof document !== 'undefined' && !!document.pictureInPictureEnabled;

  const say = useCallback((text: string) => {
    setFlash(text);
    window.clearTimeout(flashTimer.current);
    flashTimer.current = window.setTimeout(() => setFlash(''), 900);
  }, []);

  useEffect(
    () => () => {
      window.clearTimeout(flashTimer.current);
      window.clearTimeout(pulseTimer.current);
      window.clearTimeout(skipTimer.current);
    },
    [],
  );

  const pulseNow = useCallback(() => {
    setPulse(true);
    window.clearTimeout(pulseTimer.current);
    pulseTimer.current = window.setTimeout(() => setPulse(false), 700);
  }, []);

  const applySpeed = useCallback(
    (s: number) => {
      setSpeed(s);
      remember(SPEED_KEY, s);
      if (video.current) video.current.playbackRate = s;
      say(`${s}×`);
    },
    [say],
  );

  const toggle = useCallback(() => {
    const v = video.current;
    if (!v) return;
    if (v.paused) void v.play().catch(() => undefined);
    else v.pause();
  }, []);

  const jump = useCallback((by: number) => {
    const v = video.current;
    if (!v) return;
    v.currentTime = Math.min(v.duration || Infinity, Math.max(0, v.currentTime + by));
  }, []);

  const skipBy = useCallback(
    (by: number) => {
      jump(by);
      setSkip((p) => ({ ...accumulateSkip(p, by), n: (p?.n ?? 0) + 1 }));
      window.clearTimeout(skipTimer.current);
      skipTimer.current = window.setTimeout(() => setSkip(null), 800);
    },
    [jump],
  );

  const pip = useCallback(async () => {
    const v = video.current;
    if (!v) return;
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else await v.requestPictureInPicture();
    } catch {
      say('Picture-in-picture is not available');
    }
  }, [say]);

  const fullscreen = useCallback(() => {
    const el = box.current;
    if (!el) return;
    if (document.fullscreenElement) void document.exitFullscreen();
    else void el.requestFullscreen?.().catch(() => undefined);
  }, []);

  useEffect(() => {
    const v = video.current;
    if (!v) return;
    v.volume = volume;
    v.playbackRate = speed;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const onFs = () => setFull(document.fullscreenElement === box.current);
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement || t.isContentEditable) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const k = e.key;
      if (k === 'k') toggle();
      else if (k === 'j') skipBy(-10);
      else if (k === 'l') skipBy(10);
      else if (k === 'm') {
        const v = video.current;
        if (v) v.muted = !v.muted;
      } else if (k === 't') onTheater();
      else if (k === 'p' && canPip) void pip();
      else if (k === ']' || k === '>') applySpeed(stepSpeed(video.current?.playbackRate ?? speed, 1));
      else if (k === '[' || k === '<') applySpeed(stepSpeed(video.current?.playbackRate ?? speed, -1));
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [toggle, skipBy, onTheater, pip, canPip, applySpeed, speed]);

  // While the video plays, left/right skip in the video and up/down change the volume, instead of moving to another file or scrolling the page.
  useEffect(() => {
    const onArrow = (e: KeyboardEvent) => {
      const k = e.key;
      if (k !== 'ArrowRight' && k !== 'ArrowLeft' && k !== 'ArrowUp' && k !== 'ArrowDown') return;
      if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      const t = e.target as HTMLElement;
      if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement || t.isContentEditable) return;
      const v = video.current;
      if (!v || v.paused || v.ended) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (k === 'ArrowRight') skipBy(10);
      else if (k === 'ArrowLeft') skipBy(-5);
      else {
        const next = Math.round(Math.min(1, Math.max(0, (v.muted ? 0 : v.volume) + (k === 'ArrowUp' ? 0.1 : -0.1))) * 100) / 100;
        setVol(next);
        v.muted = next === 0;
        say(`Volume ${Math.round(next * 100)}%`);
      }
    };
    window.addEventListener('keydown', onArrow, true);
    return () => window.removeEventListener('keydown', onArrow, true);
  }, [skipBy, say]);

  // Space plays or pauses instead of closing the viewer. On a focused button it keeps its normal "press" meaning.
  useEffect(() => {
    const onSpace = (e: KeyboardEvent) => {
      if (e.key !== ' ' || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      const t = e.target as HTMLElement;
      if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement || t.isContentEditable) return;
      if (/^(BUTTON|A|SUMMARY)$/.test(t.tagName)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!e.repeat) toggle();
    };
    window.addEventListener('keydown', onSpace, true);
    return () => window.removeEventListener('keydown', onSpace, true);
  }, [toggle]);

  const setVol = (n: number) => {
    const v = video.current;
    setVolume(n);
    remember(VOLUME_KEY, n);
    if (v) {
      v.volume = n;
      v.muted = n === 0;
    }
  };

  const silent = muted || volume === 0;

  return (
    <div className={`vplayer${full ? ' full' : ''}`} ref={box}>
      <div className="vp-stage">
        <video
          ref={video}
          className="look-video"
          src={src}
          preload="metadata"
          playsInline
          onClick={toggle}
          onDoubleClick={fullscreen}
          onPlay={() => {
            setPlaying(true);
            pulseNow();
          }}
          onPause={() => {
            setPlaying(false);
            pulseNow();
          }}
          onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
          onLoadedMetadata={(e) => {
            setDuration(e.currentTarget.duration);
            e.currentTarget.playbackRate = speed;
          }}
          onVolumeChange={(e) => setMuted(e.currentTarget.muted)}
        />
        <button className={`vp-big${playing ? ' playing' : ''}${pulse ? ' pulse' : ''}`} aria-label={playing ? 'Pause' : 'Play'} onClick={toggle}>
          {playing ? <Pause /> : <Play />}
        </button>
        {skip && (
          <div className={`vp-skip ${skip.side}`} key={`${skip.side}${skip.n}`} role="status" aria-label={`${skip.side === 'right' ? 'Forward' : 'Back'} ${skip.total} seconds`}>
            <span className="vp-skip-arrows" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            <b>{skip.total} seconds</b>
          </div>
        )}
        {flash && <div className="vp-flash" role="status">{flash}</div>}
      </div>
      <SeekBar
        src={src}
        time={time}
        duration={duration}
        onSeek={(t) => {
          const v = video.current;
          if (v) v.currentTime = t;
        }}
      />
      <div className="vp-row">
        <button className="vp-btn" aria-label={playing ? 'Pause' : 'Play'} onClick={toggle}>
          {playing ? <Pause /> : <Play />}
          <Tip>{playing ? 'Pause' : 'Play'} (Space)</Tip>
        </button>
        <div className="vp-vol">
          <button
            className="vp-btn"
            aria-label={silent ? 'Unmute' : 'Mute'}
            onClick={() => {
              const v = video.current;
              if (!v) return;
              if (v.muted || v.volume === 0) {
                v.muted = false;
                if (v.volume === 0) setVol(0.6);
              } else v.muted = true;
            }}
          >
            <Speaker muted={silent} />
            <Tip>{silent ? 'Unmute' : 'Mute'} (M)</Tip>
          </button>
          <input
            className="vp-volume"
            type="range"
            min={0}
            max={100}
            step={1}
            value={silent ? 0 : Math.round(volume * 100)}
            aria-label="Volume"
            onChange={(e) => setVol(Number(e.target.value) / 100)}
          />
        </div>
        <span className="vp-time">
          {clockTime(time)} / {clockTime(duration)}
        </span>
        <div className="vp-right">
          <div className="vp-speed" role="radiogroup" aria-label="Playback speed">
            {SPEEDS.map((s) => (
              <button key={s} role="radio" className={`vp-chip${s === speed ? ' on' : ''}`} aria-checked={s === speed} onClick={() => applySpeed(s)} title={`${s}× speed ([ and ] to step)`}>
                {s}×
              </button>
            ))}
          </div>
          <button className="vp-btn" aria-label="Download" onClick={onDownload}>
            <I.download size={22} />
            <Tip>Download</Tip>
          </button>
          {canPip && (
            <button className="vp-btn" aria-label="Picture in picture" onClick={() => void pip()}>
              <Pip />
              <Tip>Picture-in-picture (P)</Tip>
            </button>
          )}
          <button className={`vp-btn vp-theater${theater ? ' on' : ''}`} aria-label={theater ? 'Exit theater mode' : 'Theater mode'} aria-pressed={theater} onClick={onTheater}>
            <Theater on={theater} />
            <Tip>{theater ? 'Exit theater' : 'Theater mode'} (T)</Tip>
          </button>
          <button className="vp-btn" aria-label="Full screen" onClick={fullscreen}>
            <Full />
            <Tip>Full screen</Tip>
          </button>
        </div>
      </div>
    </div>
  );
}
