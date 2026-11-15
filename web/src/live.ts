import { useEffect, useRef, useSyncExternalStore } from 'react';

// One quiet connection to the server. Whenever something in the drive changes, `tick` goes up and every view that cares reloads itself.
let tick = 0;
let timer = 0;
let waiting = false;
const listeners = new Set<() => void>();

function announce() {
  // A hidden tab catches up the moment it is looked at again.
  if (document.hidden) {
    waiting = true;
    return;
  }
  window.clearTimeout(timer);
  timer = window.setTimeout(() => {
    tick += 1;
    for (const l of listeners) l();
  }, 300);
}

/** Starts listening; returns a function that stops. Call once while signed in. */
export function startLive(): () => void {
  if (typeof EventSource === 'undefined') return () => {};
  const source = new EventSource('/api/events');
  let dropped = false;
  source.onmessage = announce;
  source.onerror = () => {
    dropped = true;
  };
  // After a lost connection returns, anything could have changed meanwhile.
  source.onopen = () => {
    if (dropped) announce();
    dropped = false;
  };
  const onVisible = () => {
    if (!document.hidden && waiting) {
      waiting = false;
      announce();
    }
  };
  document.addEventListener('visibilitychange', onVisible);
  return () => {
    source.close();
    window.clearTimeout(timer);
    document.removeEventListener('visibilitychange', onVisible);
  };
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

/** Runs `fn` each time the drive changes (never on first show, when the view loads itself). */
export function useOnLive(fn: () => void) {
  const now = useSyncExternalStore(subscribe, () => tick);
  const seen = useRef(now);
  const latest = useRef(fn);
  latest.current = fn;
  useEffect(() => {
    if (now === seen.current) return;
    seen.current = now;
    latest.current();
  }, [now]);
}
