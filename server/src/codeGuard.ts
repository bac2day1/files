import type { CodeLock } from './db.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** Wrong codes in a row from one address: [strikes, pause]. Strict, because one address is probably a guesser. */
const IP_STEPS: [number, number][] = [
  [3, 5 * MIN],
  [4, 30 * MIN],
  [5, DAY],
];

/** Wrong codes in a row from anywhere. */
const ALL_STEPS: [number, number][] = [
  [3, MIN],
  [5, 15 * MIN],
  [7, HOUR],
];

/** With a passkey set up, this many wrong codes in a row switches code sign-in off until a passkey is used. */
export const SWITCH_OFF_AT = 10;

export type CodeStatus = { mode: 'open' } | { mode: 'paused'; until: number } | { mode: 'off' };

export interface WrongResult {
  status: CodeStatus;
  /** Tries left before the next pause, or null when already past the last step. */
  triesLeft: number | null;
  /** Tries left before code sign-in switches off, when that is close. */
  offIn: number | null;
  switchedOff: boolean;
}

export const freshLock = (): CodeLock => ({ strikes: 0, pausedUntil: 0, off: false });

const pauseFor = (steps: [number, number][], strikes: number) => steps.reduce((ms, [at, d]) => (strikes >= at ? d : ms), 0);
const triesUntil = (steps: [number, number][], strikes: number) => {
  const next = steps.find(([at]) => strikes < at);
  return next ? next[0] - strikes : null;
};

/**
 * Escalating limits for authenticator and backup codes. The passkey is the main way in, so
 * code guessing gets slower and slower and finally stops until a passkey proves it is the owner.
 */
export class CodeGuard {
  private ips = new Map<string, { strikes: number; pausedUntil: number }>();

  constructor(
    private lock: () => CodeLock,
    private hasPasskey: () => boolean,
  ) {}

  status(ip: string, now = Date.now()): CodeStatus {
    const lock = this.lock();
    if (lock.off) return { mode: 'off' };
    const until = Math.max(lock.pausedUntil, this.ips.get(ip)?.pausedUntil ?? 0);
    return until > now ? { mode: 'paused', until } : { mode: 'open' };
  }

  wrong(ip: string, now = Date.now()): WrongResult {
    const lock = this.lock();
    const entry = this.ips.get(ip) ?? { strikes: 0, pausedUntil: 0 };
    entry.strikes++;
    lock.strikes++;
    const ipPause = pauseFor(IP_STEPS, entry.strikes);
    if (ipPause) entry.pausedUntil = now + ipPause;
    this.ips.set(ip, entry);
    if (this.ips.size > 2000) for (const [k, v] of this.ips) if (v.pausedUntil <= now) this.ips.delete(k);

    let switchedOff = false;
    if (lock.strikes >= SWITCH_OFF_AT) {
      if (this.hasPasskey()) {
        lock.off = true;
        switchedOff = true;
      } else {
        lock.pausedUntil = now + DAY;
      }
    } else {
      const pause = pauseFor(ALL_STEPS, lock.strikes);
      if (pause) lock.pausedUntil = now + pause;
    }

    const left = [triesUntil(IP_STEPS, entry.strikes), triesUntil(ALL_STEPS, lock.strikes)].filter((n): n is number => n !== null);
    const offIn = this.hasPasskey() && !lock.off && SWITCH_OFF_AT - lock.strikes <= 3 ? SWITCH_OFF_AT - lock.strikes : null;
    return { status: this.status(ip, now), triesLeft: left.length ? Math.min(...left) : null, offIn, switchedOff };
  }

  /** A correct code from this address. */
  right(ip: string) {
    const lock = this.lock();
    lock.strikes = 0;
    lock.pausedUntil = 0;
    this.ips.delete(ip);
  }

  /** A passkey sign-in proves it is the owner, so everything opens up again. Returns true if codes had been switched off. */
  passkey(): boolean {
    const was = this.lock().off;
    this.clear();
    return was;
  }

  clear() {
    Object.assign(this.lock(), freshLock());
    this.ips.clear();
  }
}

export function describeWait(ms: number): string {
  const mins = Math.max(1, Math.ceil(ms / MIN));
  if (mins < 60) return `${mins} minute${mins === 1 ? '' : 's'}`;
  const hours = Math.ceil(mins / 60);
  return `${hours} hour${hours === 1 ? '' : 's'}`;
}
