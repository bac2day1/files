import { useCallback, useEffect, useState } from 'react';
import { api } from './api';
import { Login, Setup } from './AuthViews';
import { FilesView } from './FilesView';
import { LinksView } from './LinksView';

type SessionState = 'loading' | 'needs-setup' | 'logged-out' | 'logged-in';
type Tab = 'files' | 'links';

export function App() {
  const [state, setState] = useState<SessionState>('loading');
  const [tab, setTab] = useState<Tab>('files');

  const refresh = useCallback(async () => {
    try {
      const s = await api<{ state: SessionState }>('GET', '/api/session');
      setState(s.state);
    } catch {
      setState('logged-out');
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  if (state === 'loading') return <div className="center muted">Loading…</div>;
  if (state === 'needs-setup') return <Setup onDone={refresh} />;
  if (state === 'logged-out') return <Login onDone={refresh} />;

  const logout = async () => {
    await api('POST', '/api/logout').catch(() => {});
    setState('logged-out');
  };

  return (
    <div className="shell">
      <header className="top">
        <div className="brand">
          <span className="logo">📁</span> Files
        </div>
        <nav className="tabs">
          <button className={tab === 'files' ? 'on' : ''} onClick={() => setTab('files')}>
            Files
          </button>
          <button className={tab === 'links' ? 'on' : ''} onClick={() => setTab('links')}>
            Shared links
          </button>
        </nav>
        <button className="ghost" onClick={logout}>
          Sign out
        </button>
      </header>
      <main className="page">
        {tab === 'files' ? <FilesView onExpired={refresh} /> : <LinksView onExpired={refresh} />}
      </main>
    </div>
  );
}
