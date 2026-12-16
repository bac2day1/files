import { useSyncExternalStore } from 'react';

export type SettingsTab = 'activity' | 'links' | 'security' | 'people' | 'users';

/** Every place in the app has an address, so refreshing stays put and places can be bookmarked or linked to. */
export type Route =
  | { page: 'files'; path: string; view?: string }
  | { page: 'trash' }
  | { page: 'settings'; tab: SettingsTab }
  | { page: 'search'; q: string; type?: string; folder?: string; here?: boolean };

const SETTINGS_SLUGS: Record<SettingsTab, string> = { activity: 'activity', links: 'links', security: 'security', people: 'known-people', users: 'logins' };
const SLUG_TABS = Object.fromEntries(Object.entries(SETTINGS_SLUGS).map(([k, v]) => [v, k])) as Record<string, SettingsTab>;
SLUG_TABS.people = 'users';

const clean = (p: string) => p.split('/').filter(Boolean).join('/');
const encodePath = (p: string) => clean(p).split('/').filter(Boolean).map(encodeURIComponent).join('/');
const decode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

export function parseRoute(pathname: string, search: string, hash = ''): Route {
  // Older addresses kept the folder after a "#", like /#/Trips. They still work.
  if (hash.startsWith('#/')) return { page: 'files', path: clean(decode(hash.slice(2))) };
  const parts = pathname.split('/').filter(Boolean).map(decode);
  const q = new URLSearchParams(search);
  if (parts[0] === 'files' || parts.length === 0) {
    const view = q.get('view');
    return { page: 'files', path: clean(parts.slice(1).join('/')), ...(view ? { view: clean(view) } : {}) };
  }
  if (parts[0] === 'trash' && parts.length === 1) return { page: 'trash' };
  if (parts[0] === 'people' && parts.length === 1) return { page: 'settings', tab: 'people' };
  if (parts[0] === 'settings') return { page: 'settings', tab: SLUG_TABS[parts[1] ?? ''] ?? 'activity' };
  if (parts[0] === 'search') {
    const type = q.get('type');
    const folder = q.get('folder');
    return {
      page: 'search',
      q: q.get('q') ?? '',
      ...(type && type !== 'all' ? { type } : {}),
      ...(folder ? { folder: clean(folder) } : {}),
      ...(folder && q.get('here') === '1' ? { here: true } : {}),
    };
  }
  return { page: 'files', path: '' };
}

export function routeHref(r: Route): string {
  if (r.page === 'trash') return '/trash';
  if (r.page === 'settings') return `/settings/${SETTINGS_SLUGS[r.tab]}`;
  if (r.page === 'search') {
    const q = new URLSearchParams({ q: r.q });
    if (r.type && r.type !== 'all') q.set('type', r.type);
    if (r.folder) q.set('folder', r.folder);
    if (r.folder && r.here) q.set('here', '1');
    return `/search?${q.toString().replace(/\+/g, '%20')}`;
  }
  const base = r.path ? `/files/${encodePath(r.path)}` : '/';
  return r.view ? `${base}?view=${encodeURIComponent(r.view)}` : base;
}

const listeners = new Set<() => void>();
let snapshot: { href: string; route: Route } | null = null;

function current(): Route {
  const href = window.location.href;
  if (snapshot?.href !== href) snapshot = { href, route: parseRoute(window.location.pathname, window.location.search, window.location.hash) };
  return snapshot.route;
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  if (listeners.size === 1) window.addEventListener('popstate', notify);
  return () => {
    listeners.delete(fn);
    if (listeners.size === 0) window.removeEventListener('popstate', notify);
  };
}

function notify() {
  for (const fn of listeners) fn();
}

/** Goes somewhere. `replace` swaps the current history entry instead of adding one (for typing, flipping files and fixing up addresses). */
export function navigate(r: Route, opts: { replace?: boolean; state?: unknown } = {}) {
  const href = routeHref(r);
  const here = window.location.pathname + window.location.search + window.location.hash;
  if (href === here && !opts.state) return;
  window.history[opts.replace ? 'replaceState' : 'pushState'](opts.state ?? null, '', href);
  notify();
}

export const goTo = (path: string) => navigate({ page: 'files', path });

export function useRoute(): Route {
  return useSyncExternalStore(subscribe, current);
}

/** Rewrites an old "#/folder" address (or an unknown one) into its proper form without adding a history entry. */
export function tidyAddress() {
  const r = current();
  const href = routeHref(r);
  if (window.location.hash.startsWith('#/') || /^\/(?:settings\/)?people\/?$/.test(window.location.pathname) ||
      (r.page === 'files' && !r.path && !r.view && window.location.pathname !== '/')) {
    window.history.replaceState(null, '', href);
    snapshot = null;
  }
}
