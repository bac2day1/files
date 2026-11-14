import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api';
import { ActivityView } from './ActivityView';
import { Login, Setup } from './AuthViews';
import { Toasts, useToasts } from './Dialogs';
import { pageTitle } from './fileTypes';
import { FilesView, goTo } from './FilesView';
import { I } from './Icons';
import { LinksView } from './LinksView';
import { SearchView } from './SearchView';
import { SettingsModal } from './SettingsModal';
import { TrashView } from './TrashView';

type SessionState = 'loading' | 'needs-setup' | 'logged-out' | 'logged-in';
type Tab = 'files' | 'links' | 'activity' | 'trash';

const TAB_NAMES: Record<Tab, string> = { files: 'Files', links: 'Shared links', activity: 'Activity', trash: 'Trash' };

export function App() {
  const [state, setState] = useState<SessionState>('loading');
  const [passkeys, setPasskeys] = useState(false);
  const [tab, setTab] = useState<Tab>('files');
  const [path, setPath] = useState('');
  const [query, setQuery] = useState('');
  const [settings, setSettings] = useState(false);
  const [waiting, setWaiting] = useState(0);
  const [version, setVersion] = useState(0);
  const searchBox = useRef<HTMLInputElement>(null);
  const { toasts, push, dismiss } = useToasts();

  const refresh = useCallback(async () => {
    try {
      const s = await api<{ state: SessionState; passkeys?: boolean }>('GET', '/api/session');
      setState(s.state);
      setPasskeys(!!s.passkeys);
    } catch {
      setState('logged-out');
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const searching = query.trim().length > 0;

  useEffect(() => {
    if (state !== 'logged-in') {
      document.title = 'TaG Files';
      return;
    }
    document.title = searching ? pageTitle('', `Search: ${query.trim()}`) : tab === 'files' ? pageTitle(path) : pageTitle('', TAB_NAMES[tab]);
  }, [state, tab, path, searching, query]);

  useEffect(() => {
    if (state !== 'logged-in') return;
    let live = true;
    const poll = () =>
      api<{ items: unknown[] }>('GET', '/api/incoming').then(
        (r) => live && setWaiting(r.items.length),
        () => {},
      );
    void poll();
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

  const notify = useCallback((text: string, tone?: 'ok' | 'error') => push(text, tone ? { tone } : {}), [push]);
  const bump = useCallback(() => setVersion((v) => v + 1), []);
  const showError = useCallback((m: string) => push(m, { tone: 'error' }), [push]);

  if (state === 'loading') return <div className="center muted">Loading…</div>;
  if (state === 'needs-setup') return <Setup onDone={refresh} />;
  if (state === 'logged-out') return <Login onDone={refresh} passkeys={passkeys} />;

  const logout = async () => {
    await api('POST', '/api/logout').catch(() => {});
    setState('logged-out');
  };

  const pick = (t: Tab) => {
    setQuery('');
    setTab(t);
  };

  return (
    <div className="shell">
      <header className="top">
        <div className="brand">
          <span className="logo">
            <I.folder size={22} />
          </span>
          <span className="brand-name">TaG Files</span>
        </div>
        <nav className="tabs" aria-label="Sections">
          {(Object.keys(TAB_NAMES) as Tab[]).map((t) => (
            <button key={t} className={!searching && tab === t ? 'on' : ''} onClick={() => pick(t)}>
              {TAB_NAMES[t]}
              {t === 'activity' && waiting > 0 && (
                <span className="pip" aria-label={`${waiting} waiting for approval`}>
                  {waiting}
                </span>
              )}
            </button>
          ))}
        </nav>
        <label className="searchbox">
          <I.search size={20} />
          <input
            ref={searchBox}
            type="search"
            value={query}
            placeholder="Search names and contents  ( / )"
            aria-label="Search files"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                setQuery('');
                e.currentTarget.blur();
              }
            }}
          />
        </label>
        <button className="icon-btn" aria-label="Settings" title="Settings" onClick={() => setSettings(true)}>
          <I.gear size={22} />
        </button>
        <button className="ghost" onClick={logout}>
          Sign out
        </button>
      </header>
      <main className={`page${!searching && tab === 'files' ? ' wide' : ''}`}>
        {searching ? (
          <SearchView
            query={query.trim()}
            scopePath={path}
            onGoto={(dir) => {
              setQuery('');
              setTab('files');
              goTo(dir);
            }}
            onExpired={refresh}
            onError={showError}
          />
        ) : tab === 'files' ? (
          <FilesView onExpired={refresh} onPath={setPath} />
        ) : tab === 'links' ? (
          <LinksView onExpired={refresh} />
        ) : tab === 'activity' ? (
          <ActivityView onExpired={refresh} onChanged={bump} notify={notify} />
        ) : (
          <TrashView onExpired={refresh} onChanged={bump} notify={notify} />
        )}
      </main>
      {settings && <SettingsModal onClose={() => setSettings(false)} />}
      {tab !== 'files' || searching ? <Toasts toasts={toasts} dismiss={dismiss} /> : null}
    </div>
  );
}
