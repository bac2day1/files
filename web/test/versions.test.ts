import { describe, expect, it } from 'vitest';
import { CURRENT, versionEntries, versionUrl } from '../src/versions';

const history = {
  versions: [
    { id: 'b', savedAt: 2, replacedAt: 3, size: 20, reason: 'photo' as const, photoNote: 'Enhanced' },
    { id: 'a', savedAt: 1, replacedAt: 2, size: 10, reason: 'photo' as const, photoExt: '.jpg' },
  ],
  current: { size: 30, mtime: 99 },
  textual: false,
};

describe('versionEntries', () => {
  it('lists the original first and the current file last', () => {
    const entries = versionEntries(history);
    expect(entries.map((v) => [v.no, v.key, v.label])).toEqual([
      [1, 'a', 'Original'],
      [2, 'b', 'Enhanced'],
      [3, CURRENT, 'Current'],
    ]);
  });
});

describe('versionUrl', () => {
  it('points the current file at its modified time and old ones at their id', () => {
    expect(versionUrl('a b/c.jpg', CURRENT, 99, true)).toBe('/api/image?path=a%20b%2Fc.jpg&v=99&thumb=1');
    expect(versionUrl('c.jpg', 'a', 99)).toBe('/api/image?path=c.jpg&version=a');
  });
});
