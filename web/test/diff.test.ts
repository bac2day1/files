import { describe, expect, it } from 'vitest';
import { changeCounts, collapse, sideBySide, splitLines } from '../src/diff';

describe('splitLines', () => {
  it('ignores the trailing newline and Windows line endings', () => {
    expect(splitLines('a\r\nb\n')).toEqual(['a', 'b']);
    expect(splitLines('')).toEqual([]);
  });
});

describe('sideBySide', () => {
  it('pairs an edited line with its old version and marks only the changed words', () => {
    const rows = sideBySide('one\ntwo\nthree', 'one\ntwo!\nthree');
    expect(rows.map((r) => r.kind)).toEqual(['same', 'change', 'same']);
    const change = rows[1]!;
    if (change.kind !== 'change') throw new Error('expected a change');
    expect(change.left.pieces?.filter((p) => p.hot).map((p) => p.text)).toEqual([]);
    expect(change.right.pieces?.filter((p) => p.hot).map((p) => p.text)).toEqual(['!']);
  });

  it('shows pure additions and removals on one side only', () => {
    const rows = sideBySide('a\nb\nc', 'a\nc\nd');
    expect(rows.map((r) => r.kind)).toEqual(['same', 'del', 'same', 'add']);
    expect(changeCounts(rows)).toEqual({ added: 1, removed: 1 });
  });

  it('numbers lines independently on each side', () => {
    const rows = sideBySide('a\nb', 'x\na\nb');
    const last = rows[rows.length - 1]!;
    expect(last.kind).toBe('same');
    if (last.kind === 'same') expect([last.left.n, last.right.n]).toEqual([2, 3]);
  });

  it('treats an empty "before" as everything added, which is how a file creation looks', () => {
    const rows = sideBySide('', 'hello\nworld');
    expect(rows.map((r) => r.kind)).toEqual(['add', 'add']);
  });

  it('copes with wildly different files without hanging', () => {
    const a = Array.from({ length: 3000 }, (_, i) => `left ${i}`).join('\n');
    const b = Array.from({ length: 3000 }, (_, i) => `right ${i}`).join('\n');
    const rows = sideBySide(a, b);
    expect(changeCounts(rows)).toEqual({ added: 3000, removed: 3000 });
  });

  it('finds the small edit inside a large file', () => {
    const base = Array.from({ length: 2000 }, (_, i) => `line ${i}`);
    const edited = [...base];
    edited.splice(1000, 1, 'changed');
    edited.splice(1500, 0, 'inserted');
    const rows = sideBySide(base.join('\n'), edited.join('\n'));
    expect(changeCounts(rows)).toEqual({ added: 2, removed: 1 });
  });
});

describe('collapse', () => {
  it('folds long unchanged runs but keeps context around changes', () => {
    const before = Array.from({ length: 30 }, (_, i) => `l${i}`);
    const after = [...before];
    after[15] = 'edited';
    const items = collapse(sideBySide(before.join('\n'), after.join('\n')), 2);
    expect(items.filter((i) => i.kind === 'skip')).toEqual([
      { kind: 'skip', count: 13 },
      { kind: 'skip', count: 12 },
    ]);
    expect(items.some((i) => i.kind === 'change')).toBe(true);
  });
});
