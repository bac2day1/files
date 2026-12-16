import { describe, expect, it } from 'vitest';
import { parseRoute, routeHref, type Route } from '../src/route';

const roundTrip = (r: Route) => {
  const url = new URL(routeHref(r), 'https://files.test');
  return parseRoute(url.pathname, url.search, url.hash);
};

describe('page addresses', () => {
  it('round-trips every kind of page, including awkward folder and file names', () => {
    const routes: Route[] = [
      { page: 'files', path: '' },
      { page: 'files', path: '', view: 'Welcome.txt' },
      { page: 'files', path: 'Trips/Lisbon 2026' },
      { page: 'files', path: 'Odd #1/50% off?/café', view: 'Odd #1/50% off?/café/notes & plans.md' },
      { page: 'files', path: 'Trips', view: 'Recipes/Garlic noodles.md' },
      { page: 'trash' },
      { page: 'people' },
      { page: 'settings', tab: 'links' },
      { page: 'settings', tab: 'users' },
      { page: 'search', q: 'zanzibar beach' },
      { page: 'search', q: 'a+b & c', type: 'image', folder: 'Trips', here: true },
    ];
    for (const r of routes) expect(roundTrip(r)).toEqual(r);
  });

  it('reads friendly and old addresses', () => {
    expect(routeHref({ page: 'settings', tab: 'users' })).toBe('/settings/people');
    expect(routeHref({ page: 'files', path: 'Trips/Lisbon 2026' })).toBe('/files/Trips/Lisbon%202026');
    expect(parseRoute('/', '', '#/Trips/Lisbon%202026')).toEqual({ page: 'files', path: 'Trips/Lisbon 2026' });
    expect(parseRoute('/settings/nope', '', '')).toEqual({ page: 'settings', tab: 'activity' });
    expect(parseRoute('/somewhere-else', '', '')).toEqual({ page: 'files', path: '' });
    expect(parseRoute('/search', '?q=x&here=1', '')).toEqual({ page: 'search', q: 'x' });
  });
});
