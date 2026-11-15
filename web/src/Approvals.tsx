import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, api, formatAgo, formatSize, type IncomingFile } from './api';
import { I } from './Icons';
import { useOnLive } from './live';

/** How often the page asks the server for newly arrived uploads. Short, so an approval shows up within a few seconds. */
const POLL_MS = 4000;

type Verdict = 'approve' | 'reject';

export interface Announcement {
  key: number;
  ids: string[];
}

/** Watches for uploads waiting for the owner's OK. New arrivals are announced once; everything outstanding stays in `items`. */
export function useApprovals({
  enabled,
  onExpired,
  notify,
  onChanged,
}: {
  enabled: boolean;
  onExpired: () => void;
  notify: (text: string, tone?: 'ok' | 'error') => void;
  onChanged: () => void;
}) {
  const [items, setItems] = useState<IncomingFile[]>([]);
  const [announced, setAnnounced] = useState<Announcement[]>([]);
  const known = useRef(new Set<string>());
  const nextKey = useRef(1);
  const live = useRef(enabled);
  live.current = enabled;

  const refresh = useCallback(async () => {
    try {
      const r = await api<{ items: IncomingFile[] }>('GET', '/api/incoming');
      if (!live.current) return;
      const ids = r.items.map((f) => f.id);
      const fresh = ids.filter((id) => !known.current.has(id));
      known.current = new Set(ids);
      setItems(r.items);
      setAnnounced((list) => {
        const still = list.map((a) => ({ ...a, ids: a.ids.filter((id) => ids.includes(id)) })).filter((a) => a.ids.length > 0);
        return fresh.length ? [...still, { key: nextKey.current++, ids: fresh }] : still;
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onExpired();
    }
  }, [onExpired]);

  useEffect(() => {
    if (!enabled) {
      known.current = new Set();
      setItems([]);
      setAnnounced([]);
      return;
    }
    void refresh();
    const tick = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    const t = window.setInterval(tick, POLL_MS);
    document.addEventListener('visibilitychange', tick);
    window.addEventListener('focus', tick);
    return () => {
      window.clearInterval(t);
      document.removeEventListener('visibilitychange', tick);
      window.removeEventListener('focus', tick);
    };
  }, [enabled, refresh]);
  useOnLive(() => {
    if (enabled) void refresh();
  });

  const decide = useCallback(
    async (ids: string[], verdict: Verdict) => {
      try {
        const r = await api<{ approved?: string[]; failed?: { id: string; error: string }[] }>('POST', `/api/incoming/${verdict}`, { ids });
        const failed = r.failed?.[0];
        if (verdict === 'approve') {
          const n = r.approved?.length ?? 0;
          if (n) notify(`${n} file${n === 1 ? '' : 's'} added to the folder`);
          if (failed) notify(failed.error, 'error');
        } else {
          notify(`${ids.length === 1 ? 'Upload' : `${ids.length} uploads`} denied and removed`);
        }
        onChanged();
      } catch (err) {
        notify((err as Error).message, 'error');
      }
      await refresh();
    },
    [notify, onChanged, refresh],
  );

  const dismiss = useCallback((key: number) => setAnnounced((l) => l.filter((a) => a.key !== key)), []);

  return { items, announced, decide, dismiss };
}

const describe = (f: IncomingFile) => `${formatSize(f.size)} · for ${f.folder || 'Home'}${f.label ? ` · “${f.label}”` : ''}`;

/** Pop-ups for fresh uploads, with one-tap Approve and Deny. They stay until answered or closed. */
export function ApprovalToasts({
  items,
  announced,
  decide,
  dismiss,
  onReview,
}: {
  items: IncomingFile[];
  announced: Announcement[];
  decide: (ids: string[], verdict: Verdict) => Promise<void>;
  dismiss: (key: number) => void;
  onReview: () => void;
}) {
  if (announced.length === 0) return null;
  return (
    <div className="appr-toasts" aria-live="polite">
      {announced.slice(-3).map((a) => {
        const files = a.ids.map((id) => items.find((f) => f.id === id)).filter((f): f is IncomingFile => !!f);
        if (files.length === 0) return null;
        const one = files.length === 1 ? files[0]! : null;
        const approvable = files.filter((f) => f.canApprove).map((f) => f.id);
        const all = files.map((f) => f.id);
        return (
          <div className="appr-toast" key={a.key} role="alert">
            <span className="appr-ico">
              <I.mail size={22} />
            </span>
            <div className="appr-body">
              <strong title={one?.name}>{one ? one.name : `${files.length} new files are waiting for your OK`}</strong>
              <span className="muted tiny">{one ? `${describe(one)} · ${formatAgo(one.at)}` : `${files.map((f) => f.name).slice(0, 2).join(', ')}${files.length > 2 ? ` and ${files.length - 2} more` : ''}`}</span>
              <span className="appr-btns">
                {approvable.length > 0 && (
                  <button className="primary small icon-text" onClick={() => void decide(approvable, 'approve')}>
                    <I.check size={16} /> {one ? 'Approve' : 'Approve all'}
                  </button>
                )}
                <button className="ghost small icon-text" onClick={() => void decide(all, 'reject')}>
                  <I.close size={16} /> {one ? 'Deny' : 'Deny all'}
                </button>
                {!one && (
                  <button
                    className="ghost small"
                    onClick={() => {
                      dismiss(a.key);
                      onReview();
                    }}
                  >
                    Review
                  </button>
                )}
              </span>
            </div>
            <button className="icon-btn tiny-btn" aria-label="Close this notice (the upload stays waiting)" title="Close (it stays in your inbox)" onClick={() => dismiss(a.key)}>
              <I.close size={14} />
            </button>
          </div>
        );
      })}
    </div>
  );
}

/** The mail icon in the header. It only exists while something is waiting, and opens the list of uploads to approve or deny. */
export function ApprovalInbox({
  items,
  decide,
  open,
  setOpen,
}: {
  items: IncomingFile[];
  decide: (ids: string[], verdict: Verdict) => Promise<void>;
  open: boolean;
  setOpen: (o: boolean) => void;
}) {
  const wrap = useRef<HTMLDivElement>(null);
  const count = items.length;

  useEffect(() => {
    if (count === 0) setOpen(false);
  }, [count, setOpen]);

  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('mousedown', away);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', away);
      window.removeEventListener('keydown', onKey);
    };
  }, [open, setOpen]);

  if (count === 0) return null;
  const approvable = items.filter((f) => f.canApprove).map((f) => f.id);
  return (
    <div className="appr-wrap" ref={wrap}>
      <button
        className={`icon-btn has-badge${open ? ' on' : ''}`}
        aria-label={`${count} upload${count === 1 ? '' : 's'} waiting for your OK`}
        aria-haspopup="true"
        aria-expanded={open}
        title="Uploads waiting for your OK"
        onClick={() => setOpen(!open)}
      >
        <I.mail size={22} />
        <span className="badge-dot">{count > 99 ? '99+' : count}</span>
      </button>
      {open && (
        <div className="appr-panel" aria-label="Uploads waiting for your OK">
          <div className="appr-head">
            <strong>Waiting for your OK ({count})</strong>
            {approvable.length > 1 && (
              <button className="primary small" onClick={() => void decide(approvable, 'approve')}>
                Approve all
              </button>
            )}
          </div>
          <div className="appr-list">
            {items.map((f) => (
              <div className="appr-item" key={f.id}>
                <div className="appr-body">
                  <strong title={f.name}>{f.name}</strong>
                  <span className="muted tiny">
                    {describe(f)} · {formatAgo(f.at)}
                  </span>
                  {!f.canApprove && <span className="muted tiny">Its upload link was removed, so it can only be denied.</span>}
                </div>
                <span className="appr-btns">
                  {f.canApprove && (
                    <button className="primary small icon-text" onClick={() => void decide([f.id], 'approve')}>
                      <I.check size={16} /> Approve
                    </button>
                  )}
                  <button className="ghost small icon-text" onClick={() => void decide([f.id], 'reject')}>
                    <I.close size={16} /> Deny
                  </button>
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
