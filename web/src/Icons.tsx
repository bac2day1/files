import type { CSSProperties, ReactNode } from 'react';
import { typeOf, type Kind } from './fileTypes';

type P = { size?: number; className?: string };

const base = (children: ReactNode, { size = 20, className }: P) => (
  <svg
    className={className}
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    focusable="false"
  >
    {children}
  </svg>
);

export const I = {
  magic: (p: P) => base(<><path d="m3 18 11-11 3 3-11 11H3zM11 10l3 3M6 3v5M3.5 5.5h5M19 2v4M17 4h4M19 14v6M16 17h6" /></>, p),
  eye: (p: P) => base(<><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z" /><circle cx="12" cy="12" r="3" /></>, p),
  link: (p: P) => base(<><path d="M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1 1" /><path d="M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1-1" /></>, p),
  upload: (p: P) => base(<><path d="M12 16V4" /><path d="m7 9 5-5 5 5" /><path d="M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3" /></>, p),
  inbox: (p: P) => base(<><path d="M12 3v11" /><path d="m7.5 10 4.5 4.5 4.5-4.5" /><path d="M3 14v5a1 1 0 0 0 1 1h16a1 1 0 0 0 1-1v-5" /></>, p),
  folderUp: (p: P) => base(<><path d="M3 7a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7Z" /><path d="M12 16v-5.5" /><path d="m9.5 13 2.5-2.5 2.5 2.5" /></>, p),
  download: (p: P) => base(<><path d="M12 4v11" /><path d="m7 10 5 5 5-5" /><path d="M4 18v1a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-1" /></>, p),
  trash: (p: P) => base(<><path d="M4 7h16" /><path d="M9 7V4h6v3" /><path d="m6 7 1 13h10l1-13" /><path d="M10 11v5M14 11v5" /></>, p),
  edit: (p: P) => base(<><path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16v4Z" /><path d="m13.5 6.5 4 4" /></>, p),
  calendar: (p: P) => base(<><rect x="3" y="5" width="18" height="16" rx="3" /><path d="M7 3v4M17 3v4M3 10h18M8 15h2M14 15h2" /></>, p),
  sparkleEdit: (p: P) => base(<><path d="m3 17 10-10 4 4L7 21l-5 1zM11 9l4 4" /><path d="M18 1c.5 3 1 3.5 4 4-3 .5-3.5 1-4 4-.5-3-1-3.5-4-4 3-.5 3.5-1 4-4ZM5 3v5M2.5 5.5h5M19 15v6M16 18h6" /></>, p),
  star: (p: P) => base(<path d="m12 3 2.7 5.6 6.1.8-4.5 4.3 1.1 6.1L12 16.9 6.6 19.8l1.1-6.1L3.2 9.4l6.1-.8L12 3Z" />, p),
  move: (p: P) => base(<><path d="M3 7a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7Z" /><path d="M9 14h6M13 11l3 3-3 3" /></>, p),
  qr: (p: P) => base(<><rect x="3" y="3" width="7" height="7" rx="1" /><rect x="14" y="3" width="7" height="7" rx="1" /><rect x="3" y="14" width="7" height="7" rx="1" /><path d="M14 14h3v3M21 14v.01M14 21h3M21 17v4h-1" /></>, p),
  history: (p: P) => base(<><path d="M3 12a9 9 0 1 0 3-6.7" /><path d="M3 4v5h5" /><path d="M12 8v4l3 2" /></>, p),
  folderPlus: (p: P) => base(<><path d="M3 7a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7Z" /><path d="M12 11v5M9.5 13.5h5" /></>, p),
  search: (p: P) => base(<><circle cx="11" cy="11" r="6.5" /><path d="m20 20-4.2-4.2" /></>, p),
  gear: (p: P) => base(<><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1A2 2 0 1 1 4.2 17l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.9l-.1-.1A2 2 0 1 1 7 4.2l.1.1a1.7 1.7 0 0 0 1.9.3h0a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1A2 2 0 1 1 19.8 7l-.1.1a1.7 1.7 0 0 0-.3 1.9v0a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z" /></>, p),
  close: (p: P) => base(<path d="m6 6 12 12M18 6 6 18" />, p),
  mail: (p: P) => base(<><rect x="3" y="5" width="18" height="14" rx="2.5" /><path d="m3.8 7.2 8.2 6.3 8.2-6.3" /></>, p),
  check: (p: P) => base(<path d="m5 12.5 4.5 4.5L19 7.5" />, p),
  chevron: (p: P) => base(<path d="m9 6 6 6-6 6" />, p),
  up: (p: P) => base(<path d="m6 15 6-6 6 6" />, p),
  down: (p: P) => base(<path d="m6 9 6 6 6-6" />, p),
  home: (p: P) => base(<><path d="m3 11 9-7 9 7" /><path d="M5 10v10h14V10" /><path d="M10 20v-5h4v5" /></>, p),
  activity: (p: P) => base(<path d="M3 12h4l3-8 4 16 3-8h4" />, p),
  chart: (p: P) => base(<><path d="M4 20h16" /><rect x="5.5" y="11" width="3" height="6" rx="1" /><rect x="10.5" y="6" width="3" height="11" rx="1" /><rect x="15.5" y="13" width="3" height="4" rx="1" /></>, p),
  tidy: (p: P) => base(<><path d="M4 6h9M4 12h16M4 18h12" /><path d="m18 3 .9 2.1L21 6l-2.1.9L18 9l-.9-2.1L15 6l2.1-.9L18 3Z" /></>, p),
  key: (p: P) => base(<><circle cx="7.5" cy="12" r="4.5" /><circle cx="6.5" cy="12" r="0.9" fill="currentColor" stroke="none" /><path d="M12 12h9M17.5 12v3.5M21 12v2.5" /></>, p),
  shield: (p: P) => base(<><path d="M12 3 5 6v6c0 4.5 3 7.5 7 9 4-1.5 7-4.5 7-9V6l-7-3Z" /><path d="m9 12 2.2 2.2L15 10" /></>, p),
  undo: (p: P) => base(<><path d="M9 14 4 9l5-5" /><path d="M4 9h10a6 6 0 0 1 0 12h-3" /></>, p),
  zip: (p: P) => base(<><path d="M5 3h9l5 5v13H5V3Z" /><path d="M14 3v5h5M10 8h1.5M10 11h1.5M10 14h1.5" /><rect x="9.5" y="16" width="3" height="3" rx=".5" /></>, p),
  alert: (p: P) => base(<><path d="M12 4 2.5 20h19L12 4Z" /><path d="M12 10v4.5M12 17.5v.01" /></>, p),
  clock: (p: P) => base(<><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>, p),
  plus: (p: P) => base(<path d="M12 5v14M5 12h14" />, p),
  restore: (p: P) => base(<><path d="M3 12a9 9 0 1 0 3-6.7" /><path d="M3 4v5h5" /></>, p),
  external: (p: P) => base(<><path d="M14 4h6v6" /><path d="M20 4 10 14" /><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" /></>, p),
  folder: (p: P) => base(<path d="M3 7a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7Z" />, p),
  more: (p: P) => base(<path d="M5 12h.01M12 12h.01M19 12h.01" strokeWidth="3" />, p),
  menu: (p: P) => base(<path d="M4 7h16M4 12h16M4 17h16" />, p),
  list: (p: P) => base(<path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01" />, p),
  sun: (p: P) => base(<><circle cx="12" cy="12" r="4" /><path d="M12 2.5v2.2M12 19.3v2.2M2.5 12h2.2M19.3 12h2.2M5.3 5.3l1.6 1.6M17.1 17.1l1.6 1.6M18.7 5.3l-1.6 1.6M6.9 17.1l-1.6 1.6" /></>, p),
  moon: (p: P) => base(<path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5Z" />, p),
  auto: (p: P) => base(<><circle cx="12" cy="12" r="8.5" /><path d="M12 3.5v17a8.5 8.5 0 0 0 0-17Z" fill="currentColor" /></>, p),
  redo: (p: P) => base(<><path d="m15 14 5-5-5-5" /><path d="M20 9H10a6 6 0 0 0 0 12h3" /></>, p),
  save: (p: P) => base(<><path d="M5 4h11l3 3v13H5V4Z" /><path d="M8 4v5h7V4M8 20v-6h8v6" /></>, p),
  columns: (p: P) => base(<><rect x="3" y="5" width="18" height="14" rx="2" /><path d="M12 5v14" /></>, p),
  sidebar: (p: P) => base(<><rect x="3" y="5" width="18" height="14" rx="2" /><path d="M15 5v14" /></>, p),
  compare: (p: P) => base(<><rect x="3" y="5" width="18" height="14" rx="2" /><path d="M12 3v18" /><path d="m8.5 10-2 2 2 2" /><path d="m15.5 10 2 2-2 2" /></>, p),
  wrap: (p: P) => base(<><path d="M3 6h18" /><path d="M3 12h14a3.5 3.5 0 0 1 0 7h-4" /><path d="m15 16-3 3 3 3" /><path d="M3 18h5" /></>, p),
  users: (p: P) => base(<><circle cx="9" cy="8" r="3.5" /><path d="M2.5 20a6.5 6.5 0 0 1 13 0" /><circle cx="17" cy="9" r="2.6" /><path d="M17 14.2a5.2 5.2 0 0 1 4.5 5.8" /></>, p),
  logout: (p: P) => base(<><path d="M10 4H6a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h4" /><path d="M16 8l4 4-4 4" /><path d="M20 12H10" /></>, p),
};

export function StarFilled({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" aria-hidden="true">
      <path d="m12 3 2.7 5.6 6.1.8-4.5 4.3 1.1 6.1L12 16.9 6.6 19.8l1.1-6.1L3.2 9.4l6.1-.8L12 3Z" />
    </svg>
  );
}

const GLYPHS: Record<Kind, ReactNode> = {
  folder: <path d="M3 8a1.5 1.5 0 0 1 1.5-1.5H9l2 2h8.5A1.5 1.5 0 0 1 21 10v8a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18V8Z" fill="currentColor" stroke="none" />,
  text: <path d="M7 8h10M7 12h10M7 16h6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />,
  code: <path d="m9 8-4 4 4 4M15 8l4 4-4 4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" fill="none" />,
  web: <g stroke="currentColor" strokeWidth="1.6" fill="none" strokeLinecap="round"><circle cx="12" cy="12" r="6.5" /><path d="M5.5 12h13M12 5.5c2 2 2 11 0 13M12 5.5c-2 2-2 11 0 13" /></g>,
  image: <g stroke="currentColor" strokeWidth="1.6" fill="none" strokeLinecap="round" strokeLinejoin="round"><rect x="5" y="6" width="14" height="12" rx="2" /><circle cx="9.5" cy="10.5" r="1.3" /><path d="m6 17 4-4 3 3 2-2 3 3" /></g>,
  video: <path d="M9 7.5v9l7.5-4.5L9 7.5Z" fill="currentColor" stroke="none" />,
  pdf: <path d="M8 16V8h3a2 2 0 0 1 0 4H8M15 16V8h2.5M15 12h2" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" fill="none" />,
  data: <g stroke="currentColor" strokeWidth="1.6" fill="none" strokeLinecap="round"><rect x="5" y="6" width="14" height="12" rx="1.5" /><path d="M5 10h14M5 14h14M10 6v12" /></g>,
  other: <path d="M8 7h5l3 3v7H8V7Z" stroke="currentColor" strokeWidth="1.6" fill="none" strokeLinejoin="round" />,
};

/** A colour-coded tile so every kind of file is recognisable at a glance. */
export function FileTile({ name, isDir = false, size = 40 }: { name: string; isDir?: boolean; size?: number }) {
  const t = typeOf(name, isDir);
  return (
    <span
      className={`tile tile-${t.kind}`}
      style={{ width: size, height: size, ['--tile' as string]: t.color } as CSSProperties}
      role="img"
      aria-label={t.label}
      title={t.label}
    >
      <svg width={size * 0.62} height={size * 0.62} viewBox="0 0 24 24" aria-hidden="true">
        {GLYPHS[t.kind]}
      </svg>
    </span>
  );
}
