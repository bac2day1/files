import { describe, expect, it } from 'vitest';
import { base32Decode, base32Encode, hotp, totp, verifyTotp } from '../src/totp.js';
import { parseRange } from '../src/range.js';
import { cleanName, cleanSegments, isAllowedUpload } from '../src/paths.js';
import { FailureLimiter } from '../src/auth.js';
import { CodeGuard, freshLock } from '../src/codeGuard.js';
import { groupTypes } from '../src/pages.js';
import { resolveUpscaleTarget } from '../src/photoEdit.js';
import { classifyCopilotFailure, classifyHttpFailure, parseRetryAfterMs } from '../src/photoProviders.js';
import { KEEP_DAYS, StatsStore } from '../src/stats.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('link stats storage', () => {
  it('keeps old visits as lifetime totals, survives a restart, and moves totals with renames', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swh-stats-'));
    try {
      const DAY = 86_400_000;
      const now = Date.now();
      const s = new StatsStore(dir);
      s.record({ t: now - (KEEP_DAYS + 5) * DAY, k: 'view', l: 'L1', p: 'A/old.txt', v: 'a' });
      s.record({ t: now - (KEEP_DAYS + 4) * DAY, k: 'dl', l: 'L1', p: 'A/old.txt', v: 'a' });
      s.record({ t: now - DAY, k: 'view', l: 'L1', p: 'A/old.txt', v: 'b' });
      s.prune(now);
      await s.close();

      const back = new StatsStore(dir);
      const r = back.report({ path: 'A/old.txt' }, '90d', 0, () => undefined, now);
      expect(r.totals.views).toBe(1);
      expect(r.lifetime).toMatchObject({ views: 2, downloads: 1 });
      expect(back.opens().get('A')).toBe(3);
      expect(back.summaries(now).get('L1')).toMatchObject({ views: 3, visitors: 1 });

      back.followMove('A', 'B');
      expect(back.report({ path: 'B/old.txt' }, '90d', 0, () => undefined, now).lifetime.views).toBe(2);
      expect(back.opens().get('A')).toBeUndefined();
      await back.close();
      expect(JSON.parse(fs.readFileSync(path.join(dir, 'stats.json'), 'utf8')).archive['p:B/old.txt']).toMatchObject({ v: 1, d: 1 });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('groupTypes', () => {
  it('sorts allowed extensions into labelled groups and keeps unknown ones under Other', () => {
    const groups = groupTypes(['docx', 'pdf', 'png', 'jpg', 'zzz']);
    expect(groups.map((g) => g.title)).toEqual(expect.arrayContaining(['Documents', 'Pictures', 'Other']));
    expect(groups.find((g) => g.title === 'Documents')!.chips.flatMap((c) => c.exts)).toEqual(expect.arrayContaining(['docx', 'pdf']));
    expect(groups.find((g) => g.title === 'Other')!.chips).toEqual([{ label: 'ZZZ', exts: ['zzz'] }]);
  });

  it('shows nothing for groups that have no allowed types', () => {
    expect(groupTypes(['mp4']).map((g) => g.title)).toEqual(['Video']);
  });
});

describe('totp', () => {
  const secret = base32Encode(Buffer.from('12345678901234567890'));

  it('matches the RFC 6238 test vector', () => {
    expect(hotp(base32Decode(secret), 1)).toBe('287082');
    expect(totp(secret, 59_000)).toBe('287082');
  });

  it('rejects replays of an already used step', () => {
    const now = 1_700_000_000_000;
    const step = verifyTotp(secret, totp(secret, now), 0, now);
    expect(step).not.toBeNull();
    expect(verifyTotp(secret, totp(secret, now), step!, now)).toBeNull();
  });

  it('rejects wrong or malformed codes', () => {
    expect(verifyTotp(secret, '000000', 0, 59_000)).toBeNull();
    expect(verifyTotp(secret, 'abc', 0, 59_000)).toBeNull();
  });
});

describe('parseRange', () => {
  it('handles open, closed, suffix and invalid ranges', () => {
    expect(parseRange('bytes=0-9', 100)).toEqual({ start: 0, end: 9 });
    expect(parseRange('bytes=90-', 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange('bytes=-10', 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange('bytes=50-500', 100)).toEqual({ start: 50, end: 99 });
    expect(parseRange('bytes=100-', 100)).toBe('invalid');
    expect(parseRange(undefined, 100)).toBeNull();
  });
});

describe('path safety', () => {
  it('rejects traversal, hidden and odd names', () => {
    expect(cleanSegments('a/../b')).toBeNull();
    expect(cleanSegments('.git/config')).toBeNull();
    expect(cleanSegments('a\\b')).toBeNull();
    expect(cleanSegments('a/b/c')).toEqual(['a', 'b', 'c']);
    expect(cleanName('..')).toBeNull();
    expect(cleanName('ok name.txt')).toBe('ok name.txt');
  });

  it('keeps script-capable types away from upload passes', () => {
    expect(isAllowedUpload('page.html', 'admin')).toBe(true);
    expect(isAllowedUpload('page.html', 'pass')).toBe(false);
    expect(isAllowedUpload('pic.svg', 'pass')).toBe(false);
    expect(isAllowedUpload('movie.mp4', 'pass')).toBe(true);
    expect(isAllowedUpload('data.XML', 'pass')).toBe(true);
    expect(isAllowedUpload('pic.webp', 'pass')).toBe(true);
    expect(isAllowedUpload('run.exe', 'admin')).toBe(false);
  });
});

describe('CodeGuard', () => {
  const make = (passkeys: boolean) => {
    const lock = freshLock();
    return { lock, guard: new CodeGuard(() => lock, () => passkeys) };
  };

  it('pauses after three wrong codes from one address and clears on success', () => {
    const { guard } = make(true);
    expect(guard.wrong('a', 0).status.mode).toBe('open');
    expect(guard.wrong('a', 1).status.mode).toBe('open');
    expect(guard.wrong('a', 2).status.mode).toBe('paused');
    expect(guard.status('a', 60_000).mode).toBe('paused');
    expect(guard.status('a', 11 * 60_000).mode).toBe('open');
    guard.right('a');
    expect(guard.wrong('a', 20 * 60_000).status.mode).toBe('open');
  });

  it('switches code sign-in off after ten wrong codes until a passkey is used', () => {
    const { guard, lock } = make(true);
    let t = 0;
    let last;
    for (let i = 0; i < 10; i++) {
      t += 25 * 60 * 60_000;
      last = guard.wrong(`ip${i}`, t);
    }
    expect(last?.switchedOff).toBe(true);
    expect(lock.off).toBe(true);
    expect(guard.status('fresh', t + 1e12).mode).toBe('off');
    expect(guard.passkey()).toBe(true);
    expect(guard.status('fresh', t + 1e12).mode).toBe('open');
  });

  it('never switches off when there is no passkey to turn it back on', () => {
    const { guard, lock } = make(false);
    for (let i = 0; i < 12; i++) guard.wrong(`ip${i}`, i);
    expect(lock.off).toBe(false);
    expect(guard.status('x', 100).mode).toBe('paused');
  });
});

describe('FailureLimiter', () => {
  it('blocks after the limit and clears when the window passes', () => {
    const l = new FailureLimiter(2, 1000);
    l.fail('a', 0);
    expect(l.blocked('a', 1)).toBe(false);
    l.fail('a', 2);
    expect(l.blocked('a', 3)).toBe(true);
    expect(l.blocked('a', 2000)).toBe(false);
  });
});

describe('photo enhancement reliability and smart upscale', () => {
  it('smart upscale boosts photos under 8 MP by 2× and keeps 8 MP+ photos at 1× without crashing', () => {
    expect(resolveUpscaleTarget({ width: 2000, height: 2500 }, 'auto', 'restore', false))
      .toMatchObject({ scale: 2, target: { width: 4000, height: 5000 } });
    expect(resolveUpscaleTarget({ width: 4032, height: 3024 }, 'auto', 'restore', false))
      .toMatchObject({ scale: 1, target: { width: 4032, height: 3024 } });
    expect(resolveUpscaleTarget({ width: 4284, height: 5712 }, 'auto', 'restore', false))
      .toMatchObject({ scale: 1, target: { width: 4284, height: 5712 } });
    expect(() => resolveUpscaleTarget({ width: 4284, height: 5712 }, 2, 'restore', false))
      .toThrow(/64 megapixels/);
  });

  it('classifies OpenAI and Copilot errors accurately with retryability and actionable hints', () => {
    const rate = classifyHttpFailure('openai', 429, JSON.stringify({ error: { message: 'Rate limit reached for images', code: 'rate_limit_exceeded' } }));
    expect(rate).toMatchObject({ code: 'rate_limit', retryable: true, upstreamStatus: 429 });
    expect(rate.hint).toBeTruthy();

    const quota = classifyHttpFailure('openai', 429, JSON.stringify({ error: { message: 'You exceeded your current quota', code: 'insufficient_quota' } }));
    expect(quota).toMatchObject({ code: 'quota', retryable: false });

    const safety = classifyHttpFailure('openai', 400, JSON.stringify({ error: { message: 'Rejected by safety system', code: 'moderation_blocked' } }));
    expect(safety).toMatchObject({ code: 'safety', retryable: false });

    const copilotSize = classifyCopilotFailure('Input image payload too large: exceeds size limit');
    expect(copilotSize).toMatchObject({ status: 413, code: 'size_limit', retryable: false });

    const copilotRate = classifyCopilotFailure('HTTP 429 Too Many Requests');
    expect(copilotRate).toMatchObject({ code: 'rate_limit', retryable: true });
  });

  it('parses Retry-After and OpenAI rate-limit reset headers into milliseconds', () => {
    expect(parseRetryAfterMs(new Headers({ 'retry-after': '12' }))).toBe(12_000);
    expect(parseRetryAfterMs(new Headers({ 'retry-after-ms': '2500' }))).toBe(2500);
    expect(parseRetryAfterMs(new Headers({ 'x-ratelimit-reset-requests': '1m5s' }))).toBe(65_000);
    expect(parseRetryAfterMs(new Headers())).toBeUndefined();
  });
});

