import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, api, formatAgo, formatWhen } from './api';
import { I } from './Icons';
import { useOnLive } from './live';

interface Item {
  at: number;
  kind: string;
  path: string;
  detail?: string;
}

const WORDS: Record<string, string> = {
  'user-added': 'Added a person:',
  'user-invited': 'Made a sign-up link for',
  'user-disabled': 'Switched off',
  'user-enabled': 'Switched on',
  'user-removed': 'Deleted',
  'user-passkey-removed': 'Removed a passkey for',
  upload: 'You uploaded',
  'pass-upload': 'Someone uploaded',
  delete: 'Moved to Trash',
  restore: 'Put back from Trash',
  'restore-version': 'Restored an older version of',
  replace: 'Replaced',
  edit: 'Edited',
  rename: 'Renamed to',
  move: 'Moved to',
  share: 'Shared',
  'upload-link': 'Requested files in',
  approve: 'Approved',
  reject: 'Rejected',
  'passkey-added': 'Passkey added',
  'passkey-removed': 'Passkey removed',
  'passkey-login': 'Signed in with a passkey',
  'codes-off': 'Code sign-in switched off (too many wrong codes)',
  'codes-on': 'Code sign-in switched back on by a passkey',
};

const ICONS: Record<string, keyof typeof I> = {
  upload: 'upload',
  'pass-upload': 'inbox',
  delete: 'trash',
  restore: 'undo',
  'restore-version': 'history',
  replace: 'upload',
  edit: 'edit',
  rename: 'edit',
  move: 'move',
  share: 'link',
  'upload-link': 'folderUp',
  approve: 'check',
  reject: 'close',
  'passkey-added': 'key',
  'passkey-removed': 'key',
  'passkey-login': 'key',
  'codes-off': 'shield',
  'codes-on': 'shield',
  'user-added': 'users',
  'user-invited': 'users',
  'user-disabled': 'users',
  'user-enabled': 'users',
  'user-removed': 'users',
  'user-passkey-removed': 'key',
};

const GROUPS = [
  { id: '', label: 'All activity' },
  { id: 'uploads', label: 'Uploads' },
  { id: 'changes', label: 'Changes' },
  { id: 'sharing', label: 'Sharing' },
  { id: 'security', label: 'Security' },
];
const RANGES = [
  { id: '', label: 'Any time' },
  { id: 'day', label: 'Last 24 hours' },
  { id: 'week', label: 'Last 7 days' },
  { id: 'month', label: 'Last 30 days' },
];
const PAGE = 40;

interface Page {
  items: Item[];
  total: number;
  hasMore: boolean;
}

function dayLabel(ts: number): string {
  const d = new Date(ts);
  const today = new Date();
  const start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((start(today) - start(d)) / 86400000);
  if (diff <= 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', ...(d.getFullYear() !== today.getFullYear() ? { year: 'numeric' } : {}) });
}

export function ActivityView({ onExpired, notify }: { onExpired: () => void; notify: (text: string, tone?: 'ok' | 'error') => void }) {
  const [items, setItems] = useState<Item[] | null>(null);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  const [group, setGroup] = useState('');
  const [range, setRange] = useState('');
  const run = useRef(0);
  const busy = useRef(false);
  const sentinel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const t = window.setTimeout(() => setQ(text.trim()), 250);
    return () => window.clearTimeout(t);
  }, [text]);

  const fetchPage = useCallback(
    async (offset: number, limit = PAGE): Promise<Page | null> => {
      const params = new URLSearchParams({ offset: String(offset), limit: String(limit) });
      if (q) params.set('q', q);
      if (group) params.set('group', group);
      if (range) params.set('range', range);
      try {
        return await api<Page>('GET', `/api/activity?${params}`);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) onExpired();
        else notify((err as Error).message, 'error');
        return null;
      }
    },
    [q, group, range, onExpired, notify],
  );

  useEffect(() => {
    const id = ++run.current;
    busy.current = false;
    setItems(null);
    void fetchPage(0).then((p) => {
      if (id !== run.current || !p) return;
      setItems(p.items);
      setTotal(p.total);
      setHasMore(p.hasMore);
    });
  }, [fetchPage]);

  // New activity appears at the top without losing the pages already scrolled through.
  useOnLive(() => {
    if (items === null) return;
    const id = run.current;
    void fetchPage(0, Math.min(200, Math.max(PAGE, items.length))).then((p) => {
      if (id !== run.current || !p) return;
      setItems(p.items);
      setTotal(p.total);
      setHasMore(p.hasMore);
    });
  });

  const more = useCallback(async () => {
    if (busy.current || !hasMore || items === null) return;
    busy.current = true;
    setLoadingMore(true);
    const id = run.current;
    const p = await fetchPage(items.length);
    busy.current = false;
    setLoadingMore(false);
    if (id !== run.current || !p) return;
    setItems((cur) => [...(cur ?? []), ...p.items]);
    setTotal(p.total);
    setHasMore(p.hasMore);
  }, [fetchPage, hasMore, items]);

  useEffect(() => {
    const el = sentinel.current;
    if (!el || !hasMore || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && void more(), { rootMargin: '300px' });
    io.observe(el);
    return () => io.disconnect();
  }, [more, hasMore]);

  const filtered = !!(q || group || range);

  return (
    <>
      <div className="act-bar">
        <label className="act-search">
          <I.search size={20} />
          <input type="search" value={text} onChange={(e) => setText(e.target.value)} placeholder="Search activity" aria-label="Search activity" />
          {text && (
            <button type="button" className="icon-btn" aria-label="Clear search" onClick={() => setText('')}>
              <I.close size={18} />
            </button>
          )}
        </label>
        <select className="act-select" value={group} onChange={(e) => setGroup(e.target.value)} aria-label="Kind of activity">
          {GROUPS.map((g) => (
            <option key={g.id} value={g.id}>
              {g.label}
            </option>
          ))}
        </select>
        <select className="act-select" value={range} onChange={(e) => setRange(e.target.value)} aria-label="Time range">
          {RANGES.map((r) => (
            <option key={r.id} value={r.id}>
              {r.label}
            </option>
          ))}
        </select>
      </div>
      {items !== null && items.length > 0 && (
        <p className="muted tiny act-count" role="status">
          {total} {total === 1 ? 'entry' : 'entries'}
          {filtered ? ' match' : ''}
        </p>
      )}

      <div className="panel list">
        {items === null && <div className="empty muted">Loading…</div>}
        {items?.length === 0 && (
          <div className="empty muted">{filtered ? 'Nothing matches. Try different words or clear the filters.' : 'Nothing yet. Your uploads, moves and shares will show up here.'}</div>
        )}
        {items?.map((a, i) => {
          const day = dayLabel(a.at);
          const Icon = I[ICONS[a.kind] ?? 'activity'];
          return (
            <Fragment key={`${a.at}-${i}`}>
              {(i === 0 || dayLabel(items[i - 1]!.at) !== day) && <div className="feed-day">{day}</div>}
              <div className="item feed">
                <span className="feed-icon" aria-hidden="true">
                  <Icon size={18} />
                </span>
                <span className="name">
                  <span className="muted">{WORDS[a.kind] ?? a.kind}</span> {a.path && <strong>{a.path}</strong>}
                  {a.detail && <span className="muted tiny block">{a.detail}</span>}
                </span>
                <span className="feed-time muted tiny" title={formatWhen(a.at)}>
                  {formatAgo(a.at)}
                </span>
              </div>
            </Fragment>
          );
        })}
        {hasMore && (
          <div className="feed-more" ref={sentinel}>
            <button className="btn ghost small" disabled={loadingMore} onClick={() => void more()}>
              {loadingMore ? 'Loading…' : 'Load more'}
            </button>
          </div>
        )}
      </div>
    </>
  );
}
