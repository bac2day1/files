import { describe, expect, it } from 'vitest';
import { base32Decode, base32Encode, hotp, totp, verifyTotp } from '../src/totp.js';
import { parseRange } from '../src/range.js';
import { cleanName, cleanSegments, isAllowedUpload } from '../src/paths.js';
import { FailureLimiter } from '../src/auth.js';
import { groupTypes } from '../src/pages.js';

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
    expect(isAllowedUpload('run.exe', 'admin')).toBe(false);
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
