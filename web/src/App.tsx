import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api';
import { ApprovalInbox, ApprovalToasts, useApprovals } from './Approvals';
import { Invite, Login, Setup } from './AuthViews';
import { ConfirmModal, Toasts, useToasts } from './Dialogs';
import { pageTitle } from './fileTypes';
import { COMPACT, useMedia } from './device';
import { FilesView } from './FilesView';
import { I } from './Icons';
import { People } from './People';
import { startLive, useOnLive } from './live';
import { goTo, navigate, tidyAddress, useRoute, type Route } from './route';
import { SearchView } from './SearchView';
import { SettingsView, type SettingsTab } from './SettingsView';
import { THEME_NAMES, useTheme, type ThemeMode } from './theme';
import { TrashView } from './TrashView';

type SessionState = 'loading' | 'needs-setup' | 'logged-out' | 'logged-in';

const SETTINGS_NAMES: Record<SettingsTab, string> = { activity: 'Activity', links: 'Shared links', security: 'Security', users: 'People' };

const ThemeIcon = ({ mode, size }: { mode: ThemeMode; size: number }) => {
  const Icon = mode === 'auto' ? I.auto : mode === 'light' ? I.sun : I.moon;
  return <Icon size={size} />;
};

export function App() {
  const [state, setState] = useState<SessionState>('loading');
  const [passkeys, setPasskeys] = useState(false);
  const [me, setMe] = useState<{ name: string; role: 'admin' | 'member' } | null>(null);
  const [invite, setInvite] = useState(() => new URLSearchParams(window.location.search).get('invite') ?? '');
  const route = useRoute();
  const tab = route.page === 'search' ? 'files' : route.page;
  // Where a search starts from (and where clearing it goes back to).
  const folder = route.page === 'files' ? route.path : route.page === 'search' ? (route.folder ?? '') : '';
  const lastFolder = useRef(folder);
  if (route.page === 'files') lastFolder.current = route.path;
  const lastSettings = useRef<SettingsTab>('activity');
  if (route.page === 'settings') lastSettings.current = route.tab;
  const query = route.page === 'search' ? route.q : '';
  const [trashCount, setTrashCount] = useState(0);
  const [version, setVersion] = useState(0);
  const [signingOut, setSigningOut] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [inboxOpen, setInboxOpen] = useState(false);
  const compact = useMedia(COMPACT);
  const { mode: themeMode, next: nextTheme, cycle: cycleTheme } = useTheme();
  const searchBox = useRef<HTMLInputElement>(null);
  const { toasts, push, dismiss } = useToasts();

  const refresh = useCallback(async () => {
    try {
      const s = await api<{ state: SessionState; passkeys?: boolean; user?: { name: string; role: 'admin' | 'member' } }>('GET', '/api/session');
      setState(s.state);
      setPasskeys(!!s.passkeys);
      setMe(s.user ?? null);
    } catch {
      setState('logged-out');
    }
  }, []);

  useEffect(() => {
    void refresh();
    tidyAddress();
  }, [refresh]);

  const notify = useCallback((text: string, tone?: 'ok' | 'error') => push(text, tone ? { tone } : {}), [push]);
  const bump = useCallback(() => setVersion((v) => v + 1), []);
  const showError = useCallback((m: string) => push(m, { tone: 'error' }), [push]);
  const approvals = useApprovals({ enabled: state === 'logged-in', onExpired: refresh, notify, onChanged: bump });
  const waiting = approvals.items.length;

  const searching = query.trim().length > 0;
  const admin = me?.role !== 'member';

  // A search address with nothing to search for, or a page someone isn't allowed, settles on the nearest real place.
  useEffect(() => {
    if (state !== 'logged-in') return;
    if (route.page === 'search' && !route.q.trim()) navigate({ page: 'files', path: route.folder ?? '' }, { replace: true });
    if (route.page === 'settings' && route.tab === 'users' && me && !admin) navigate({ page: 'settings', tab: 'activity' }, { replace: true });
  }, [state, route, me, admin]);

  useEffect(() => {
    if (state !== 'logged-in') {
      document.title = 'Files';
      return;
    }
    const where = searching
      ? pageTitle('', `Search: ${query.trim()}`)
      : route.page === 'files'
        ? pageTitle(route.path)
        : pageTitle('', route.page === 'settings' ? `Settings · ${SETTINGS_NAMES[route.tab]}` : route.page === 'people' ? 'Known people' : 'Trash');
    document.title = waiting > 0 ? `(${waiting}) ${where}` : where;
  }, [state, route, searching, query, waiting]);

  useEffect(() => {
    if (state !== 'logged-in') return;
    return startLive();
  }, [state]);
  useOnLive(bump);

  useEffect(() => {
    if (state !== 'logged-in') return;
    let live = true;
    const poll = () => {
      api<{ items: unknown[] }>('GET', '/api/trash').then(
        (r) => live && setTrashCount(r.items.length),
        () => {},
      );
    };
    poll();
    const t = window.setInterval(poll, 60000);
    return () => {
      live = false;
      window.clearInterval(t);
    };
  }, [state, tab, version]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (e.key === '/' && !/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) && !t.isContentEditable && !document.querySelector('[role="dialog"]')) {
        e.preventDefault();
        searchBox.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    if (!moreOpen) return;
    const close = () => setMoreOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close();
    window.addEventListener('mousedown', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [moreOpen]);

  if (state === 'loading') return <div className="center muted">Loading…</div>;
if (invite) {
  return (
    <Invite
      token={invite}
      onDone={() => {
        setInvite('');
        void refresh();
      }}
    />
  );
}
  if (state === 'needs-setup') return <Setup onDone={refresh} />;
  if (state === 'logged-out') return <Login onDone={refresh} passkeys={passkeys} />;

  const logout = async () => {
    await api('POST', '/api/logout').catch(() => {});
    setState('logged-out');
  };

  const inMenu = (fn: () => void) => {
    setMoreOpen(false);
    fn();
  };

  const pick = (t: 'trash' | 'settings') => navigate(t === 'trash' ? { page: 'trash' } : { page: 'settings', tab: lastSettings.current });

  const home = () => goTo('');

  /** Typing starts a search (one history entry); further typing just updates it; emptying the box goes back to the folder. */
  const typeQuery = (v: string) => {
    if (route.page === 'search') {
      if (v === '') navigate({ page: 'files', path: route.folder ?? '' }, { replace: true });
      else navigate({ ...route, q: v }, { replace: true });
    } else if (v.trim()) {
      navigate({ page: 'search', q: v, ...(lastFolder.current ? { folder: lastFolder.current } : {}) });
    }
  };
  const searchRoute = route.page === 'search' ? route : null;
  const setSearch = (patch: Partial<Extract<Route, { page: 'search' }>>) => searchRoute && navigate({ ...searchRoute, ...patch }, { replace: true });

  return (
    <div className="shell">
      <header className="top">
        <button className="brand" onClick={home} aria-label="Files, back to all files" title="Back to all files">
          <span className="logo">
            <I.folder size={22} />
          </span>
          <span className="brand-name">Files</span>
        </button>
        <label className="searchbox">
          <I.search size={20} />
          <input
            ref={searchBox}
            type="search"
            value={query}
            placeholder={compact ? 'Search files' : 'Search names and contents  ( / )'}
            aria-label="Search files"
            enterKeyHint="search"
            onChange={(e) => typeQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                typeQuery('');
                e.currentTarget.blur();
              }
            }}
          />
        </label>
        <ApprovalInbox items={approvals.items} decide={approvals.decide} open={inboxOpen} setOpen={setInboxOpen} />
        <div className="hdr-icons">
          <button className={`icon-btn${tab === 'people' ? ' on' : ''}`} title="Known people" aria-label="Known people" onClick={() => navigate({ page: 'people' })}>
            <I.users size={22} />
          </button>
          <button
            className="icon-btn"
            aria-label={`Theme: ${THEME_NAMES[themeMode]}. Switch to ${THEME_NAMES[nextTheme]}`}
            title={`Theme: ${THEME_NAMES[themeMode]} (click for ${THEME_NAMES[nextTheme]})`}
            onClick={cycleTheme}
          >
            <ThemeIcon mode={themeMode} size={22} />
          </button>
          <button className={`icon-btn has-badge${!searching && tab === 'trash' ? ' on' : ''}`} aria-label={trashCount ? `Trash, ${trashCount} items` : 'Trash'} title="Trash" onClick={() => pick('trash')}>
            <I.trash size={22} />
            {trashCount > 0 && <span className="badge-dot">{trashCount > 99 ? '99+' : trashCount}</span>}
          </button>
          <button className={`icon-btn${!searching && tab === 'settings' ? ' on' : ''}`} aria-label="Settings" title="Settings" onClick={() => pick('settings')}>
            <I.gear size={22} />
          </button>
          <button className="icon-btn" aria-label="Sign out" title="Sign out" onClick={() => setSigningOut(true)}>
            <I.logout size={22} />
          </button>
        </div>
        <div className="hdr-more">
          <button
            className={`icon-btn${moreOpen ? ' on' : ''}`}
            aria-label="Menu"
            aria-haspopup="menu"
            aria-expanded={moreOpen}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={() => setMoreOpen((o) => !o)}
          >
            <I.more size={24} />
          </button>
          {moreOpen && (
            <div className="hdr-menu" role="menu" onMouseDown={(e) => e.stopPropagation()}>
              <button role="menuitem" onClick={() => inMenu(() => navigate({ page: 'people' }))}>
                <I.users size={22} /> Known people
              </button>
              <button role="menuitem" onClick={() => inMenu(() => pick('trash'))}>
                <I.trash size={22} /> Trash
                {trashCount > 0 && <span className="pip">{trashCount > 99 ? '99+' : trashCount}</span>}
              </button>
              <button role="menuitem" onClick={() => inMenu(() => pick('settings'))}>
                <I.gear size={22} /> Settings
              </button>
              <button role="menuitem" onClick={() => inMenu(cycleTheme)}>
                <ThemeIcon mode={themeMode} size={22} /> Theme: {THEME_NAMES[themeMode]}
              </button>
              <hr />
              <button role="menuitem" onClick={() => inMenu(() => setSigningOut(true))}>
                <I.logout size={22} /> Sign out
              </button>
            </div>
          )}
        </div>
      </header>
      <main className={`page${!searching && tab === 'files' ? ' wide' : ''}`}>
        {searching && searchRoute ? (
          <SearchView
            query={query.trim()}
            scopePath={folder}
            type={searchRoute.type ?? 'all'}
            here={!!searchRoute.here}
            onType={(type) => setSearch({ type })}
            onHere={(here) => setSearch({ here })}
            onGoto={(dir) => goTo(dir)}
            onExpired={refresh}
            onError={showError}
            onChanged={bump}
            push={push}
          />
        ) : route.page === 'files' ? (
          <FilesView onExpired={refresh} path={route.path} view={route.view} />
        ) : route.page === 'people' ? (
          <People />
        ) : route.page === 'settings' ? (
          <SettingsView tab={route.tab} onTab={(t) => navigate({ page: 'settings', tab: t })} onExpired={refresh} notify={notify} admin={admin} />
        ) : (
          <TrashView onExpired={refresh} onChanged={bump} notify={notify} />
        )}
      </main>
      {signingOut && (
        <ConfirmModal
          title="Sign out?"
          confirm="Sign out"
          onClose={() => setSigningOut(false)}
          onConfirm={() => {
            setSigningOut(false);
            void logout();
          }}
        >
          You will need your passkey{me?.role === 'member' ? '' : ' or authenticator code'} to get back in.
        </ConfirmModal>
      )}
      {!inboxOpen && <ApprovalToasts items={approvals.items} announced={approvals.announced} decide={approvals.decide} dismiss={approvals.dismiss} onReview={() => setInboxOpen(true)} />}
      {tab !== 'files' || searching ? <Toasts toasts={toasts} dismiss={dismiss} /> : null}
    </div>
  );
}
