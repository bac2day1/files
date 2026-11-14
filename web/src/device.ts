import { useSyncExternalStore } from 'react';

// Phones and tablets: no real hover. Layout changes for narrow screens live in styles.css with the same breakpoint.
export const NO_HOVER = '(hover: none)';
export const COMPACT = '(max-width: 900px), (hover: none)';

export const matches = (q: string) => typeof window !== 'undefined' && window.matchMedia(q).matches;

export function useMedia(q: string): boolean {
  return useSyncExternalStore(
    (cb) => {
      const m = window.matchMedia(q);
      m.addEventListener('change', cb);
      return () => m.removeEventListener('change', cb);
    },
    () => window.matchMedia(q).matches,
    () => false,
  );
}
