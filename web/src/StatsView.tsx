import { useEffect, useState, type ReactNode } from 'react';
import { ApiError, api, type StatsReport, type StatsTotals } from './api';
import { FileTile, I } from './Icons';
import { Modal } from './Modals';

/** What a stats view covers: one file or folder (from every link that reaches it), one link, or every link. */
export type StatsScope = { kind: 'path'; path: string; dir: boolean } | { kind: 'link'; id: string; request?: boolean } | { kind: 'all' };

type Range = StatsReport['range'];
const RANGES: { key: Range; label: string; long: string }[] = [
  { key: '24h', label: '24 hours', long: 'the last 24 hours' },
  { key: '7d', label: '7 days', long: 'the last 7 days' },
  { key: '30d', label: '30 days', long: 'the last 30 days' },
  { key: '90d', label: '90 days', long: 'the last 90 days' },
];

type Metric = Exclude<keyof StatsTotals, 'watched'>;
const METRICS: Record<Metric, { label: string; one: string; many: string; help: string }> = {
  visitors: { label: 'Visitors', one: 'visitor', many: 'visitors', help: 'Different people. Each browser counts once, however often it comes back.' },
  visits: { label: 'Visits', one: 'visit', many: 'visits', help: 'Separate trips to your links. A visit ends after 30 minutes without activity.' },
  views: { label: 'Page views', one: 'page view', many: 'page views', help: 'Times a page or file was opened.' },
  downloads: { label: 'Downloads', one: 'download', many: 'downloads', help: 'Files and ZIPs saved by visitors.' },
  plays: { label: 'Video plays', one: 'play', many: 'plays', help: 'Times someone started a video (once per page).' },
  uploads: { label: 'Uploads', one: 'upload', many: 'uploads', help: 'Files received through file requests.' },
};

const DEVICES: Record<string, string> = { p: 'Phone', t: 'Tablet', d: 'Computer' };
const nf = new Intl.NumberFormat();
const countries = (() => {
  try {
    return new Intl.DisplayNames(undefined, { type: 'region' });
  } catch {
    return null;
  }
})();

export const compactCount = (n: number) => (n < 1000 ? String(n) : new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 }).format(n));
const plural = (n: number, m: Metric) => `${nf.format(n)} ${n === 1 ? METRICS[m].one : METRICS[m].many}`;

function queryOf(scope: StatsScope) {
  if (scope.kind === 'path') return `path=${encodeURIComponent(scope.path)}&`;
  if (scope.kind === 'link') return `link=${encodeURIComponent(scope.id)}&`;
  return '';
}

function readRange(): Range {
  const saved = localStorage.getItem('files-stats-range');
  return RANGES.some((r) => r.key === saved) ? (saved as Range) : '7d';
}

/** Loads a report and keeps it fresh (every 15 seconds while the tab is visible) so "here now" stays live. */
function useReport(scope: StatsScope, range: Range) {
  const q = queryOf(scope);
  const [state, setState] = useState<{ q: string; data: StatsReport | null; error: string; loading: boolean }>({ q, data: null, error: '', loading: true });
  useEffect(() => {
    let live = true;
    const load = () => {
      setState((s) => ({ ...s, q, data: s.q === q ? s.data : null, loading: true }));
      api<StatsReport>('GET', `/api/stats?${q}range=${range}&tz=${new Date().getTimezoneOffset()}`).then(
        (data) => live && setState({ q, data, error: '', loading: false }),
        (err) => live && setState((s) => ({ ...s, loading: false, error: err instanceof ApiError && err.status === 404 ? 'This link has been removed, so its own stats are gone. Its visits still count towards the files it shared.' : (err as Error).message })),
      );
    };
    load();
    const timer = setInterval(() => !document.hidden && load(), 15_000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [q, range]);
  return state.q === q ? state : { ...state, data: null };
}

function niceTop(max: number) {
  if (max <= 1) return 1;
  const pow = 10 ** Math.floor(Math.log10(max));
  for (const f of [1, 2, 4, 5, 10]) if (f * pow >= max) return f * pow;
  return 10 * pow;
}

const time = (t: number) => new Date(t).toLocaleTimeString(undefined, { hour: 'numeric' });
const day = (t: number, opts: Intl.DateTimeFormatOptions = { weekday: 'short', month: 'short', day: 'numeric' }) => new Date(t).toLocaleDateString(undefined, opts);

function bucketLabel(t: number, step: number) {
  if (step >= 86_400_000) return day(t);
  return `${day(t)} · ${time(t)} – ${time(t + step)}`;
}

function tickLabel(i: number, t: number, range: Range): string | null {
  if (range === '24h') return i % 6 === 0 ? time(t) : null;
  if (range === '7d') return i % 4 === 0 ? day(t, { weekday: 'short' }) : null;
  if (range === '30d') return i % 5 === 0 ? day(t, { month: 'short', day: 'numeric' }) : null;
  return i % 15 === 0 ? day(t, { month: 'short', day: 'numeric' }) : null;
}

function Chart({ data, metric }: { data: StatsReport; metric: Metric }) {
  const [hover, setHover] = useState<number | null>(null);
  const values = data.series.map((b) => b[metric]);
  const max = Math.max(0, ...values);
  const top = niceTop(max);
  const total = values.reduce((a, b) => a + b, 0);
  const n = values.length;
  const peak = values.indexOf(max);
  const long = RANGES.find((r) => r.key === data.range)!.long;
  const summary = `${METRICS[metric].label} over ${long}: ${nf.format(total)} in total${max > 0 ? `, busiest ${bucketLabel(data.series[peak]!.t, data.step)} with ${nf.format(max)}` : ''}.`;
  const ticks = top % 2 === 0 ? [top, top / 2] : [top];
  const at = hover === null ? null : data.series[hover]!;
  return (
    <div className="stats-chart" role="img" aria-label={summary} onMouseLeave={() => setHover(null)}>
      <div className="stats-plot">
        {ticks.map((v) => (
          <div key={v} className="stats-gridline" style={{ bottom: `${(v / top) * 100}%` }} aria-hidden="true">
            <span>{compactCount(v)}</span>
          </div>
        ))}
        <div className="stats-gridline zero" aria-hidden="true">
          <span>0</span>
        </div>
        <div className="stats-bars" aria-hidden="true">
          {values.map((v, i) => (
            <div key={data.series[i]!.t} className={`stats-bar${hover === i ? ' on' : ''}`} onMouseEnter={() => setHover(i)} onPointerDown={() => setHover(i)}>
              <i style={{ height: v ? `max(3px, ${(v / top) * 100}%)` : 0 }} />
            </div>
          ))}
        </div>
        {at && hover !== null && (
          <div className={`stats-tip${hover > n * 0.7 ? ' left' : hover < n * 0.3 ? ' right' : ''}`} style={{ left: `${((hover + 0.5) / n) * 100}%` }} aria-hidden="true">
            <strong>{plural(values[hover]!, metric)}</strong>
            <span>{bucketLabel(at.t, data.step)}</span>
          </div>
        )}
      </div>
      <div className="stats-x" aria-hidden="true">
        {data.series.map((b, i) => {
          const label = tickLabel(i, b.t, data.range);
          return label ? (
            <span key={b.t} style={{ left: `${(i / n) * 100}%` }}>
              {label}
            </span>
          ) : null;
        })}
      </div>
    </div>
  );
}

function Trend({ now, before, range }: { now: number; before: number | undefined; range: Range }) {
  if (before === undefined) return null;
  const vs = `Compared with the ${RANGES.find((r) => r.key === range)!.label} before: ${nf.format(before)}`;
  if (before === 0) return now > 0 ? <span className="trend up" title={vs}>New</span> : null;
  const pct = Math.round(((now - before) / before) * 100);
  if (pct === 0) return <span className="trend flat" title={vs}>Same</span>;
  return (
    <span className={`trend ${pct > 0 ? 'up' : 'down'}`} title={vs}>
      {pct > 0 ? '▲' : '▼'} {Math.abs(pct)}%
    </span>
  );
}

interface Row {
  key: string;
  label: ReactNode;
  count: number;
  note?: string;
  onClick?: () => void;
}

function Breakdown({ title, rows, unit, foot, empty = 'Nothing yet' }: { title: string; rows: Row[]; unit: string; foot?: ReactNode; empty?: string }) {
  const [all, setAll] = useState(false);
  const max = Math.max(1, ...rows.map((r) => r.count));
  const shown = all ? rows : rows.slice(0, 6);
  return (
    <section className="stats-card">
      <h3>{title}</h3>
      {rows.length === 0 && <p className="muted tiny">{empty}</p>}
      <ul>
        {shown.map((r) => {
          const inner = (
            <>
              <span className="stats-meter" style={{ width: `${(r.count / max) * 100}%` }} aria-hidden="true" />
              <span className="stats-label">{r.label}</span>
              <span className="stats-count" title={r.note}>
                {nf.format(r.count)}
                <span className="sr-only"> {unit}</span>
              </span>
            </>
          );
          return <li key={r.key}>{r.onClick ? <button onClick={r.onClick}>{inner}</button> : <div>{inner}</div>}</li>;
        })}
      </ul>
      {rows.length > 6 && (
        <button className="link-btn tiny" onClick={() => setAll((a) => !a)}>
          {all ? 'Show fewer' : `Show all ${rows.length}`}
        </button>
      )}
      {foot}
    </section>
  );
}

const KIND_LABEL: Record<string, string> = { share: 'Share link', selection: 'Picked items', request: 'File request', removed: 'Removed' };

function sourceLabel(key: string): ReactNode {
  if (key === 'qr') {
    return (
      <>
        <I.qr size={16} /> Scanned a QR code
      </>
    );
  }
  if (key === 'direct') {
    return (
      <>
        <I.link size={16} /> Direct, or from a message
      </>
    );
  }
  return (
    <>
      <I.external size={16} /> {key}
    </>
  );
}

function countryLabel(code: string): ReactNode {
  if (code === 'LAN') {
    return (
      <>
        <span className="cc">LAN</span> Your local network
      </>
    );
  }
  if (code === '??') {
    return (
      <>
        <span className="cc">?</span> <span className="muted">Unknown</span>
      </>
    );
  }
  return (
    <>
      <span className="cc">{code}</span> {countries?.of(code) ?? code}
    </>
  );
}

const SUBTITLE = (scope: StatsScope) =>
  scope.kind === 'all'
    ? 'Every share link and file request together.'
    : scope.kind === 'link'
      ? 'Visits through this one link.'
      : scope.dir
        ? 'This folder’s page and everything inside it, from every link that reaches them.'
        : 'Every link that reaches this file, added together.';

export function StatsView({ scope, onOpen, brief, onMore }: { scope: StatsScope; onOpen?: (scope: StatsScope, title: string) => void; brief?: boolean; onMore?: () => void }) {
  const [range, setRangeState] = useState<Range>(readRange);
  const [metric, setMetric] = useState<Metric>('views');
  const { data, error, loading } = useReport(scope, range);
  const setRange = (r: Range) => {
    setRangeState(r);
    localStorage.setItem('files-stats-range', r);
  };

  if (error && !data) return <div className="error banner">{error}</div>;
  if (!data) return <div className="stats-wait muted">Loading stats…</div>;

  const t = data.totals;
  const life = data.lifetime;
  const nothing = life.views + life.downloads + life.plays + life.uploads === 0 && t.visits === 0;
  const cards: Metric[] = ['visitors', 'visits', 'views', 'downloads'];
  if (t.plays > 0 || life.plays > 0) cards.push('plays');
  if (t.uploads > 0 || life.uploads > 0 || (scope.kind === 'link' && scope.request)) cards.push('uploads');
  const shownMetric = cards.includes(metric) ? metric : 'views';
  const long = RANGES.find((r) => r.key === range)!.long;

  return (
    <div className={`stats${loading ? ' loading' : ''}`}>
      <div className="stats-top">
        <p className="muted tiny stats-sub">{SUBTITLE(scope)}</p>
        <span className={`stats-here${data.here ? ' on' : ''}`} title="People active through these links in the last 5 minutes">
          <i aria-hidden="true" />
          {data.here ? `${nf.format(data.here)} here now` : 'No one here right now'}
        </span>
        <div className="seg stats-range" role="group" aria-label="Time range">
          {RANGES.map((r) => (
            <button key={r.key} className={range === r.key ? 'on' : ''} aria-pressed={range === r.key} onClick={() => setRange(r.key)}>
              {r.label}
            </button>
          ))}
        </div>
      </div>

      {nothing ? (
        <div className="stats-empty">
          <span className="stats-empty-icon" aria-hidden="true">
            <I.chart size={34} />
          </span>
          <strong>No visits yet</strong>
          <p className="muted">
            {scope.kind === 'path'
              ? 'When someone opens a link that reaches this, the visit shows up here as it happens.'
              : 'When someone opens a link, the visit shows up here as it happens.'}
          </p>
        </div>
      ) : (
        <>
          <div className="stats-cards" role="group" aria-label="Pick what the chart shows">
            {cards.map((m) => (
              <button key={m} className={`stats-num${shownMetric === m ? ' on' : ''}`} aria-pressed={shownMetric === m} title={METRICS[m].help} onClick={() => setMetric(m)}>
                <span className="stats-num-label">{METRICS[m].label}</span>
                <strong>{nf.format(t[m])}</strong>
                <Trend now={t[m]} before={data.previous?.[m]} range={range} />
              </button>
            ))}
          </div>

          <Chart data={data} metric={shownMetric} />

          {t.watched !== null && (
            <div className="stats-watch">
              <I.eye size={18} />
              <span>
                Videos were watched <strong>{Math.round(t.watched * 100)}%</strong> of the way through on average
              </span>
              <span className="stats-watch-bar" aria-hidden="true">
                <i style={{ width: `${Math.round(t.watched * 100)}%` }} />
              </span>
            </div>
          )}

          <div className="stats-breakdowns">
            {data.links && scope.kind !== 'link' && (
              <Breakdown
                title="By link"
                unit="views and uploads"
                empty={`No link was opened in ${long}.`}
                rows={data.links.map((l) => ({
                  key: l.id,
                  count: l.views + l.uploads,
                  note: [plural(l.views, 'views'), l.uploads ? plural(l.uploads, 'uploads') : '', plural(l.visitors, 'visitors')].filter(Boolean).join(' · '),
                  label: (
                    <>
                      <span className="stats-name">{l.name}</span>
                      <span className={`stats-tag${l.kind === 'removed' ? ' off' : ''}`}>{KIND_LABEL[l.kind] ?? l.kind}</span>
                    </>
                  ),
                  onClick: l.kind === 'removed' || !onOpen ? undefined : () => onOpen({ kind: 'link', id: l.id, request: l.kind === 'request' }, l.name),
                }))}
              />
            )}
            {data.items && (
              <Breakdown
                title="Most opened"
                unit="views and downloads"
                empty={`Nothing was opened in ${long}.`}
                rows={data.items.map((it) => ({
                  key: it.path,
                  count: it.views + it.downloads,
                  note: [plural(it.views, 'views'), plural(it.downloads, 'downloads'), it.plays ? plural(it.plays, 'plays') : ''].filter(Boolean).join(' · '),
                  label: (
                    <>
                      <FileTile name={it.name} isDir={it.dir} size={22} />
                      <span className="stats-name">{it.name}</span>
                    </>
                  ),
                  onClick: onOpen && !(scope.kind === 'path' && scope.path === it.path) ? () => onOpen({ kind: 'path', path: it.path, dir: it.dir }, it.name) : undefined,
                }))}
              />
            )}
            {!brief && (
              <>
                <Breakdown title="How they arrived" unit="visits" rows={data.sources.map((r) => ({ key: r.key, count: r.count, label: sourceLabel(r.key) }))} />
                <Breakdown
                  title="Countries"
                  unit="visitors"
                  rows={data.countries.map((r) => ({ key: r.key, count: r.count, label: countryLabel(r.key) }))}
                  foot={
                    data.geo ? (
                      <p className="muted tiny stats-credit">
                        Countries come from{' '}
                        <a href="https://db-ip.com" target="_blank" rel="noreferrer">
                          IP Geolocation by DB-IP
                        </a>
                        , looked up on this server.
                      </p>
                    ) : (
                      <p className="muted tiny stats-credit">
                        Countries need a free file from{' '}
                        <a href="https://db-ip.com" target="_blank" rel="noreferrer">
                          DB-IP
                        </a>{' '}
                        that this server downloads once a month. Until it arrives, countries show as Unknown.
                      </p>
                    )
                  }
                />
                <Breakdown title="Devices" unit="visitors" rows={data.devices.map((r) => ({ key: r.key, count: r.count, label: DEVICES[r.key] ?? r.key }))} />
                <Breakdown title="Browsers" unit="visitors" rows={data.browsers.map((r) => ({ key: r.key, count: r.count, label: r.key }))} />
              </>
            )}
          </div>
        </>
      )}

      <div className="stats-foot muted tiny">
        {!nothing && (
          <span>
            All time{life.since ? ` (since ${day(life.since, { month: 'short', day: 'numeric', year: 'numeric' })})` : ''}: {plural(life.views, 'views')} · {plural(life.downloads, 'downloads')}
            {life.plays ? ` · ${plural(life.plays, 'plays')}` : ''}
            {life.uploads ? ` · ${plural(life.uploads, 'uploads')}` : ''}.{' '}
          </span>
        )}
        <span>Visit details are kept for 90 days.</span>
        {brief && onMore && !nothing && (
          <button className="link-btn tiny" onClick={onMore}>
            Countries, devices and more
          </button>
        )}
      </div>
    </div>
  );
}

/** Stats in a dialog. Clicking a link or file inside opens its own stats, with a way back. */
export function StatsModal({ scope, title, onClose }: { scope: StatsScope; title: string; onClose: () => void }) {
  const [stack, setStack] = useState([{ scope, title }]);
  const cur = stack[stack.length - 1]!;
  const prev = stack[stack.length - 2];
  return (
    <Modal title={`Stats · ${cur.title}`} onClose={onClose} wide="xl">
      {prev && (
        <button className="ghost small icon-text stats-back" onClick={() => setStack((s) => s.slice(0, -1))}>
          <span className="flip" aria-hidden="true">
            <I.chevron size={18} />
          </span>
          Back to {prev.title}
        </button>
      )}
      <StatsView key={JSON.stringify(cur.scope)} scope={cur.scope} onOpen={(s, t) => setStack((all) => [...all, { scope: s, title: t }])} />
      <div className="modal-actions">
        <button className="primary" onClick={onClose}>
          Done
        </button>
      </div>
    </Modal>
  );
}

/** A tiny 14-day bar strip for link rows. */
export function Spark({ days }: { days: number[] }) {
  const max = Math.max(1, ...days);
  return (
    <span className="spark" aria-hidden="true">
      {days.map((v, i) => (
        <i key={i} style={{ height: v ? `${Math.max(14, (v / max) * 100)}%` : undefined }} className={v ? '' : 'none'} />
      ))}
    </span>
  );
}
