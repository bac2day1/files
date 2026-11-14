import { useCallback, useEffect, useState } from 'react';

export type Theme = 'light' | 'dark';
/** What the person picked. "auto" follows the device and switches with it. */
export type ThemeMode = 'auto' | 'light' | 'dark';

const KEY = 'tag-theme';
const DARK_QUERY = '(prefers-color-scheme: dark)';
const BAR: Record<Theme, string> = { dark: '#0e1116', light: '#f5f6f8' };

export const THEME_NAMES: Record<ThemeMode, string> = { auto: 'Automatic', light: 'Light', dark: 'Dark' };

export function resolveTheme(mode: ThemeMode, deviceIsDark: boolean): Theme {
  return mode === 'auto' ? (deviceIsDark ? 'dark' : 'light') : mode;
}

export function nextMode(mode: ThemeMode): ThemeMode {
  return mode === 'auto' ? 'light' : mode === 'light' ? 'dark' : 'auto';
}

function saved(): ThemeMode {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' ? v : 'auto';
  } catch {
    return 'auto';
  }
}

const deviceIsDark = () => window.matchMedia?.(DARK_QUERY).matches ?? true;

/** Automatic (default), light or dark. The choice is remembered in this browser. */
export function useTheme(): { mode: ThemeMode; theme: Theme; next: ThemeMode; cycle: () => void } {
  const [mode, setMode] = useState<ThemeMode>(saved);
  const [dark, setDark] = useState(deviceIsDark);

  useEffect(() => {
    const q = window.matchMedia?.(DARK_QUERY);
    if (!q) return;
    const on = () => setDark(q.matches);
    q.addEventListener('change', on);
    return () => q.removeEventListener('change', on);
  }, []);

  const theme = resolveTheme(mode, dark);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', BAR[theme]);
  }, [theme]);

  const cycle = useCallback(() => {
    setMode((m) => {
      const n = nextMode(m);
      try {
        if (n === 'auto') localStorage.removeItem(KEY);
        else localStorage.setItem(KEY, n);
      } catch {
        // Private mode: the choice just lasts for this visit.
      }
      return n;
    });
  }, []);

  return { mode, theme, next: nextMode(mode), cycle };
}
