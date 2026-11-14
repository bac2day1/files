import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, api, formatAgo, formatWhen } from './api';
import { I } from './Icons';

interface Item {
  at: number;
  kind: string;
  path: string;
  detail?: string;
}
interface Health {
  expiringSoon: { id: string; path: string; label: string; expiresAt: number; kind: 'share' | 'upload' }[];
  missing: { id: string; path: string; label: string; kind: 'share' | 'upload' }[];
  expired: number;
}

const WORDS: Record<string, string> = {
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
  'upload-link': 'Upload link for',
  approve: 'Approved',
  reject: 'Rejected',
  'passkey-added': 'Passkey added',
  'passkey-removed': 'Passkey removed',
  'passkey-login': 'Signed in with a passkey',
  'codes-off': 'Code sign-in switched off (too many wrong codes)',
  'codes-on': 'Code sign-in switched back on by a passkey',
};

const GROUPS = [
  { id: '', label: 'Everything' },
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
  health?: Health;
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
  const [health, setHealth] = useState<Health | null>(null);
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
    async (offset: number): Promise<Page | null> => {
      const params = new URLSearchParams({ offset: String(offset), limit: String(PAGE) });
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
      if (p.health) setHealth(p.health);
    });
  }, [fetchPage]);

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

  const h = health;
  const allClear = h && h.expiringSoon.length === 0 && h.missing.length === 0;
  const filtered = !!(q || group || range);

  return (
    <>
      <h2 className="section">Link health</h2>
      <div className="health">
        {allClear && (
          <div className="health-card ok">
            <I.shield size={26} />
            <div>
              <strong>All links look healthy</strong>
              <span className="muted tiny">{h.expired ? `${h.expired} expired link${h.expired === 1 ? '' : 's'} can be cleared on Shared links.` : 'Nothing expiring this week and nothing pointing at a missing file.'}</span>
            </div>
          </div>
        )}
        {h?.missing.map((m) => (
          <div className="health-card bad" key={m.id}>
            <I.alert size={26} />
            <div>
              <strong>{m.label || m.path || 'Home'}</strong>
              <span className="muted tiny">
                This {m.kind === 'share' ? 'share' : 'upload'} link points at something that no longer exists. Turn it off under Shared links.
              </span>
            </div>
          </div>
        ))}
        {h?.expiringSoon.map((m) => (
          <div className="health-card warn" key={m.id}>
            <I.clock size={26} />
            <div>
              <strong>{m.label || m.path || 'Home'}</strong>
              <span className="muted tiny">
                {m.kind === 'share' ? 'Share' : 'Upload'} link ends {formatWhen(m.expiresAt)}.
              </span>
            </div>
          </div>
        ))}
      </div>

      <h2 className="section">Recent changes</h2>
      <div className="act-search">
        <I.search size={20} />
        <input type="search" value={text} onChange={(e) => setText(e.target.value)} placeholder="Search by file name or detail" aria-label="Search activity" />
        {text && (
          <button className="icon-btn" aria-label="Clear search" onClick={() => setText('')}>
            <I.close size={18} />
          </button>
        )}
      </div>
      <div className="filters">
        <span className="filter-label">Show</span>
        {GROUPS.map((g) => (
          <button key={g.id} className={`chip-btn${group === g.id ? ' on' : ''}`} aria-pressed={group === g.id} onClick={() => setGroup(g.id)}>
            {g.label}
          </button>
        ))}
      </div>
      <div className="filters">
        <span className="filter-label">When</span>
        <div className="seg" role="group" aria-label="Time range">
          {RANGES.map((r) => (
            <button key={r.id} className={range === r.id ? 'on' : ''} onClick={() => setRange(r.id)}>
              {r.label}
            </button>
          ))}
        </div>
        {items !== null && (
          <span className="muted tiny" role="status">
            {total} {total === 1 ? 'entry' : 'entries'}
            {filtered ? ' match' : ''}
          </span>
        )}
      </div>

      <div className="panel list">
        {items === null && <div className="empty muted">Loading…</div>}
        {items?.length === 0 && (
          <div className="empty muted">{filtered ? 'Nothing matches. Try different words or clear the filters.' : 'Nothing yet. Your uploads, moves and shares will show up here.'}</div>
        )}
        {items?.map((a, i) => {
          const day = dayLabel(a.at);
          return (
            <Fragment key={`${a.at}-${i}`}>
              {(i === 0 || dayLabel(items[i - 1]!.at) !== day) && <div className="feed-day">{day}</div>}
              <div className="item feed">
                <span className="name">
                  <span className="muted">{WORDS[a.kind] ?? a.kind}</span> {a.path && <strong>{a.path}</strong>}
                  {a.detail && <span className="muted tiny block">{a.detail}</span>}
                </span>
                <span className="muted tiny" title={formatWhen(a.at)}>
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
